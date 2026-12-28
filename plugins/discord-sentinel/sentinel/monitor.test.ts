// monitorTick against real screen sessions.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync, spawnSync } from 'child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import {
  adoptSession,
  buildBotSettings,
  buildWakeFile,
  captureScreen,
  conversationState,
  connectBot,
  listScreenIds,
  markLaunched,
  monitorTick,
  newBotState,
  projectSessionsDir,
  quitScreen,
  readCurrentProject,
  readSessionPin,
  renderMessage,
  runDirFor,
  spawnSession,
  WAKE_PROMPT,
} from './sentinel.ts'
import {
  asSessionHook,
  turnRecord,
  HOUSEKEEPING,
  compactionRecords,
  writeRecords,
  UUID,
  hasScreen,
  alive,
  logsSince,
  recordedArgs,
  recordAndStay,
} from './test-helpers.ts'

// ── The monitor tick (real files; Discord and the screen listing are stubbed) ─
describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('monitorTick', () => {
  const name = `test-tick-${process.pid}`
  const hourAgo = Date.now() - 3_600_000
  let dir: string
  let sent: string[]
  let connects: number
  let registered: boolean
  let listing: string[] | null
  let screenText: string
  let pids: number[]
  const run = () => runDirFor(name)
  const lock = () => join(process.env.SENTINEL_DIR!, 'locks', `${name}.lock`)
  const io = {
    listScreenIds: () => listing,
    captureScreen: () => screenText,
    notify: async (message: string) => { sent.push(message) },
    connect: async (_: string, state: any) => { connects++; state.status = 'idle' },
    isRegistered: () => registered,
  }
  const newState = (extra = {}) =>
    newBotState({ token: 't', label: 'Test Tick', project: join(dir, 'project'), ...extra })
  const wake = { chatId: '1', messageId: '2', author: 'owner', content: 'wake-secret', attachmentCount: 0 }
  /** A state as it is right after this daemon launched a session. */
  const launched = (resume: 'pinned' | 'continue' | 'fresh' = 'fresh', extra = {}) => {
    const state = newState(extra)
    markLaunched(state, Date.now() - 1000, resume, wake)
    return state
  }
  /** A live process standing in for the session, recorded in the lock. */
  const liveSession = () => {
    const child = Bun.spawn(['sleep', '30'])
    pids.push(child.pid)
    writeFileSync(lock(), `${child.pid}\n`)
    return child
  }
  const put = (file: string, content = '') => writeFileSync(join(run(), file), content)
  const pinNow = (transcript = join(dir, 't.jsonl')) => {
    writeFileSync(transcript, '{}\n')
    put('session.json', JSON.stringify({ session_id: UUID, transcript_path: transcript }))
  }
  const ticks = async (state: any, n = 1) => { for (let i = 0; i < n; i++) await monitorTick(name, state, io) }
  const logged = () => {
    const logs = join(process.env.SENTINEL_DIR!, 'logs')
    return readdirSync(logs).map(f => readFileSync(join(logs, f), 'utf8')).join('')
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-tick-'))
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(run(), { recursive: true })
    mkdirSync(dirname(lock()), { recursive: true })
    sent = []; connects = 0; registered = true; screenText = ''; pids = []
    listing = [`124.claude-${name}`]  // a trusted listing that has the session
  })
  afterEach(() => {
    quitScreen(`claude-${name}`)
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch {} }
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(lock(), { force: true })
    rmSync(run(), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  // Review Focus 4
  test('never counts an untrustworthy listing as a missing screen', async () => {
    const child = liveSession()
    const state = launched()
    listing = null
    await ticks(state, 20)
    expect(state.screenMisses).toBe(0)
    expect(alive(child.pid)).toBe(true)
    expect(existsSync(lock())).toBe(true)
  })

  test('lists screens every fifth tick and resets the count when the screen is there', async () => {
    liveSession()
    const state = launched()
    listing = []
    await ticks(state, 4)
    expect(state.screenMisses).toBe(0)
    await ticks(state)
    expect(state.screenMisses).toBe(1)
    listing = null
    await ticks(state, 5)
    expect(state.screenMisses).toBe(1)
    listing = [`123.claude-${name}0`, `124.claude-${name}`]
    await ticks(state, 5)
    expect(state.screenMisses).toBe(0)
  })

  // The PID in a lock with no screen may by now be anyone's, after a reboot in
  // particular. process.kill is stubbed: nothing here is a real process.
  test('drops a lock whose screen is gone on two listings, without signalling its PID', async () => {
    const pid = 999_999
    writeFileSync(lock(), `${pid}\n`)
    const kill = spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const state = launched('pinned')
      listing = [`123.claude-${name}0`]
      await ticks(state, 9)
      expect(existsSync(lock())).toBe(true)
      await ticks(state)
      expect(existsSync(lock())).toBe(false)
      expect(kill.mock.calls.length).toBeGreaterThan(0)  // the liveness checks went through the stub
      expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
      expect(logged()).toContain(`[${name}] Ending session: stale-screen`)
      expect(logged()).toContain(`[${name}] Stale lock: PID ${pid} is alive but there is no screen session — dropping the lock`)
      await ticks(state)
      expect(connects).toBe(1)
      expect(sent).toEqual([renderMessage('wake_lost', { label: 'Test Tick' })])
    } finally {
      kill.mockRestore()
    }
  })

  // Before any session is ended, one more listing says whether the lock's PID is
  // still that session. process.kill is stubbed: no real process is involved.
  // The model touches run/<bot>/new; the daemon ends the session, then resets.
  describe('counting tokens', () => {
    const usageRecord = (id: string, out: number) => JSON.stringify({
      type: 'assistant', timestamp: new Date().toISOString(),
      message: { id, usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: out } },
    }) + '\n'
    const written = () => {
      const days = JSON.parse(readFileSync(join(run(), 'usage.json'), 'utf8')).days
      return Object.values<any>(days).reduce((sum, day) => sum + day.o, 0)
    }

    test('a tick of an active session writes the ledger', async () => {
      liveSession()
      const state = launched()
      state.pendingWake = undefined
      pinNow()
      appendFileSync(join(dir, 't.jsonl'), usageRecord('m1', 7))
      await ticks(state)
      expect(written()).toBe(7)
    })

    test('reclaiming counts what came after the last tick, before /new replaces the pin', async () => {
      const child = liveSession()
      const state = launched()
      state.pendingWake = undefined
      pinNow()
      appendFileSync(join(dir, 't.jsonl'), usageRecord('m1', 7))
      await ticks(state)
      appendFileSync(join(dir, 't.jsonl'), usageRecord('m2', 5))
      put('new')
      await ticks(state)  // ends the session; counting waits for its 30 seconds
      await child.exited
      await ticks(state)  // reclaims
      expect(conversationState(run())).toBe('new-on-next-message')
      expect(written()).toBe(12)
    })
  })

  describe('/new in a session', () => {
    const pin = () => {
      pinNow()
      return readFileSync(join(run(), 'session.json'), 'utf8')
    }
    const newFile = () => join(run(), 'new')
    const doneMessage = () => renderMessage('new_done', { label: 'Test Tick' })

    test('ends the session, then resets the conversation and says so once the bot is idle', async () => {
      const child = liveSession()
      const state = launched()
      state.pendingWake = undefined
      const before = pin()
      put('new')
      const order: string[] = []
      const ordered = { ...io, connect: async (n: string, s: any) => { order.push('connect'); await io.connect(n, s) },
        notify: async (m: string) => { order.push('notify'); await io.notify(m) } }
      await monitorTick(name, state, ordered)
      await child.exited
      expect(logged()).toContain(`[${name}] Ending session: new`)
      expect(readSessionPin(run())).not.toBeNull()  // not before the session has ended
      await monitorTick(name, state, ordered)
      expect(conversationState(run())).toBe('new-on-next-message')
      expect(readFileSync(join(run(), 'session.json.previous'), 'utf8')).toBe(before)
      expect(existsSync(newFile())).toBe(false)
      expect(sent).toEqual([doneMessage()])
      expect(order).toEqual(['connect', 'notify'])
    })

    test('resets after a session that died on its own while the request was there', async () => {
      const state = launched()
      state.pendingWake = undefined
      put('ready')
      pin()
      put('new')
      await ticks(state)
      expect(conversationState(run())).toBe('new-on-next-message')
      expect(existsSync(newFile())).toBe(false)
      expect(sent).toEqual([doneMessage()])
    })

    test('says it every time, whatever was sent lately', async () => {
      for (let i = 0; i < 2; i++) {
        const state = launched()
        state.pendingWake = undefined
        put('ready')
        put('new')
        await ticks(state)
      }
      expect(sent).toEqual([doneMessage(), doneMessage()])
    })

    // A request is never lost: a file that predates the session still asks.
    test('counts a request file that is older than the session', async () => {
      const child = liveSession()
      const state = launched()
      put('new')
      utimesSync(newFile(), new Date(hourAgo), new Date(hourAgo))
      await monitorTick(name, state, io)
      await child.exited
      expect(logged()).toContain(`[${name}] Ending session: new`)
    })

    test('lets /new win over /sleep when both are there', async () => {
      const child = liveSession()
      const state = launched()
      put('sleep')
      put('new')
      await monitorTick(name, state, io)
      await child.exited
      expect(logged()).toContain(`[${name}] Ending session: new`)
    })
  })

  // The model touches run/<bot>/continue; the daemon ends the session, then pins the other conversation.
  describe('/continue in a session', () => {
    const OTHER = 'bbbbbbbb-0000-4000-8000-000000000000'
    const claudeDir = () => join(dir, 'claude')
    const folder = () => join(dir, 'project')
    const sessions = () => projectSessionsDir(folder(), claudeDir())
    const other = () => join(sessions(), `${OTHER}.jsonl`)
    const asked = () => existsSync(join(run(), 'continue'))
    const withClaude = () => ({ ...io, claudeDir: claudeDir() })
    const step = (state: any, use: any = withClaude()) => monitorTick(name, state, use)
    const talk = (path = other()) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, '{}\n')
      const at = new Date(Date.now() - 2 * 3_600_000 - 60_000)
      utimesSync(path, at, at)
    }
    const message = (key: string, path = folder()) => renderMessage(key, { label: 'Test Tick', when: '2 hours ago', path })
    /** A session that is up, its request made. */
    const asking = () => {
      const child = liveSession()
      const state = launched()
      state.pendingWake = undefined
      pinNow()
      put('continue')
      return { child, state }
    }

    test('ends the session, then pins the other conversation and says so once the bot is idle', async () => {
      talk()
      const { child, state } = asking()
      const before = readFileSync(join(run(), 'session.json'), 'utf8')
      const logs = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
      logs.mark()
      const order: string[] = []
      const ordered = { ...withClaude(), connect: async (n: string, s: any) => { order.push('connect'); await io.connect(n, s) },
        notify: async (m: string) => { order.push('notify'); await io.notify(m) } }
      await step(state, ordered)
      await child.exited
      expect(logs.read()).toContain(`[${name}] Ending session: continue`)
      expect(readSessionPin(run())!.sessionId).toBe(UUID)  // not before the session has ended
      await step(state, ordered)
      expect(readSessionPin(run())).toMatchObject({ sessionId: OTHER, source: 'continue', cwd: folder() })
      expect(readFileSync(join(run(), 'session.json.previous'), 'utf8')).toBe(before)
      expect(asked()).toBe(false)
      expect(sent).toEqual([message('continue_done')])
      expect(order).toEqual(['connect', 'notify'])
    })

    test('does not report the waking DM as lost', async () => {
      talk()
      const child = liveSession()
      const state = launched()
      pinNow()
      put('continue')
      await step(state)
      await child.exited
      await step(state)
      expect(sent).toEqual([message('continue_done')])
    })

    test('with no other conversation drops the request, keeps the session and says so once', async () => {
      const { child, state } = asking()
      await step(state)
      await step(state)
      expect(alive(child.pid)).toBe(true)
      expect(asked()).toBe(false)
      expect(readSessionPin(run())!.sessionId).toBe(UUID)
      expect(sent).toEqual([message('continue_none')])
    })

    test('says there was none when it vanished while the session was ending', async () => {
      talk()
      const { child, state } = asking()
      await step(state)
      await child.exited
      rmSync(other())
      await step(state)
      expect(readSessionPin(run())!.sessionId).toBe(UUID)
      expect(asked()).toBe(false)
      expect(sent).toEqual([message('continue_none')])
    })

    test('is carried out even when the request file is gone by the time the session is', async () => {
      talk()
      const { child, state } = asking()
      await step(state)
      await child.exited
      rmSync(join(run(), 'continue'))
      await step(state)
      expect(readSessionPin(run())!.sessionId).toBe(OTHER)
      expect(sent).toEqual([message('continue_done')])
    })

    test('says it failed when the pin cannot be replaced', async () => {
      talk()
      mkdirSync(join(run(), 'session.json.previous', 'keep'), { recursive: true })
      const { child, state } = asking()
      await step(state)
      await child.exited
      await step(state)
      expect(readSessionPin(run())!.sessionId).toBe(UUID)
      expect(asked()).toBe(false)
      expect(sent).toEqual([message('continue_failed')])
    })

    test('loses to a /new request, and is removed', async () => {
      talk()
      const { child, state } = asking()
      put('new')
      await step(state)
      await child.exited
      expect(asked()).toBe(false)
      await step(state)
      expect(conversationState(run())).toBe('new-on-next-message')
      expect(sent).toEqual([renderMessage('new_done', { label: 'Test Tick' })])
    })

    test('is carried out after a session that died on its own', async () => {
      talk()
      const state = launched()
      state.pendingWake = undefined
      put('ready')
      pinNow()
      put('continue')
      await step(state)
      expect(readSessionPin(run())!.sessionId).toBe(OTHER)
      expect(asked()).toBe(false)
      expect(sent).toEqual([message('continue_done')])
    })

    test('applies to the project a switch asked for at the same time goes to', async () => {
      const work = join(dir, 'work')
      mkdirSync(work)
      talk(join(projectSessionsDir(work, claudeDir()), `${OTHER}.jsonl`))
      const child = liveSession()
      const state = launched('fresh', { projects: { work } })
      state.pendingWake = undefined
      pinNow()
      mkdirSync(join(run(), 'switch'), { recursive: true })
      writeFileSync(join(run(), 'switch', 'work'), '')
      put('continue')
      await step(state)
      await child.exited
      await step(state)
      expect(readSessionPin(run())).toMatchObject({ sessionId: OTHER, cwd: work })
      expect(sent.at(-1)).toBe(message('continue_done', work))
      expect(sent).toHaveLength(2)
    })

    // A request is never lost.
    test('is honoured when the daemon finds the bot idle', async () => {
      talk()
      pinNow()
      put('continue')
      const state = newState()
      await step(state)
      await step(state)
      expect(readSessionPin(run())!.sessionId).toBe(OTHER)
      expect(asked()).toBe(false)
      expect(sent).toEqual([message('continue_done')])
    })

    test('is honoured when the daemon connects at start-up', async () => {
      talk()
      pinNow()
      put('continue')
      const client = { login: async () => {}, destroy: () => {} } as any
      await connectBot(name, newState(), { createClient: () => client, isRegistered: () => true, notify: async m => { sent.push(m) }, claudeDir: claudeDir() })
      expect(readSessionPin(run())!.sessionId).toBe(OTHER)
      expect(asked()).toBe(false)
      expect(sent).toEqual([message('continue_done')])
    })

    test('is honoured at launch, which then resumes that conversation', async () => {
      talk()
      pinNow()
      put('continue')
      writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
      process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
      const started = await spawnSession(name, newState().config, undefined, { claudeDir: claudeDir() })
      if (started) pids.push(started.pid)
      expect(started?.resume).toBe('pinned')
      expect(await recordedArgs(dir)).toContain(OTHER)
      expect(asked()).toBe(false)
    }, 20000)

    // The pin in place belongs to the removed project: it is parked first, not overwritten.
    test('goes back to the main folder first when the current project is no longer configured', async () => {
      talk()
      pinNow()
      put('project', 'gone\n')
      put('continue')
      const state = newState()
      await step(state)
      expect(readSessionPin(run())!.sessionId).toBe(OTHER)
      expect(JSON.parse(readFileSync(join(run(), 'pins', 'gone.json'), 'utf8')).session_id).toBe(UUID)
      expect(sent).toEqual([renderMessage('project_removed', { label: 'Test Tick', project: 'gone' }), message('continue_done')])
    })
  })

  // The model touches run/<bot>/switch/<name>; the daemon ends the session, then switches.
  describe('/project in a session', () => {
    let work: string
    let play: string
    const ask = (project: string) => {
      mkdirSync(join(run(), 'switch'), { recursive: true, mode: 0o700 })
      writeFileSync(join(run(), 'switch', project), '')
    }
    const asked = () => { try { return readdirSync(join(run(), 'switch')) } catch { return [] } }
    const withProjects = (extra = {}) => ({ projects: { work, play }, ...extra })
    const here = () => readCurrentProject(name)
    const switchedMessage = (project: string, path: string, what = 'starts a new conversation') =>
      `**Test Tick** now works in **${project}** (\`${path}\`). Your next message ${what} there.`

    const since = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
    const loggedNow = () => since.read()  // this test's lines only
    beforeEach(() => {
      since.mark()
      work = join(dir, 'work'); play = join(dir, 'play')
      mkdirSync(work); mkdirSync(play)
    })

    test('ends the session, then switches and says so once the bot is idle, in that order and once', async () => {
      const child = liveSession()
      const state = launched('fresh', withProjects())
      state.pendingWake = undefined
      ask('work')
      const order: string[] = []
      const ordered = { ...io, connect: async (n: string, s: any) => { order.push('connect'); await io.connect(n, s) },
        notify: async (m: string) => { order.push('notify'); await io.notify(m) } }
      await monitorTick(name, state, ordered)
      await child.exited
      expect(loggedNow()).toContain(`[${name}] Ending session: switch`)
      expect(here()).toBe('default')  // not before the session has ended
      await monitorTick(name, state, ordered)  // reclaims
      await monitorTick(name, state, ordered)  // idle again: nothing left to honour
      await monitorTick(name, state, ordered)
      expect(here()).toBe('work')
      expect(asked()).toEqual([])
      expect(sent).toEqual([switchedMessage('work', work)])
      expect(order).toEqual(['connect', 'notify'])
    })

    test('keeps the conversation of the project it leaves, and resumes it on the way back', async () => {
      const child = liveSession()
      const state = launched('fresh', withProjects())
      state.pendingWake = undefined
      put('ready')
      pinNow()
      const before = readFileSync(join(run(), 'session.json'), 'utf8')
      ask('work')
      await ticks(state, 2)
      await child.exited
      expect(readFileSync(join(run(), 'pins', 'default.json'), 'utf8')).toBe(before)
      expect(JSON.parse(readFileSync(join(run(), 'session.json'), 'utf8')).reset).toBe(true)
    })

    test('says it does not switch when the folder is gone, once, and does not ask again', async () => {
      rmSync(work, { recursive: true })
      const state = newState(withProjects())
      state.status = 'idle'
      ask('work')
      await ticks(state, 3)
      expect(sent).toEqual([`⚠️ **Test Tick** could not switch to **work**: its folder does not exist. It is still working in **default**.`])
      expect(asked()).toEqual([])
      expect(here()).toBe('default')
    })

    test('a request for the project the bot is already in is dropped without ending the session', async () => {
      const child = liveSession()
      const state = launched('fresh', withProjects())
      ask('default')
      await monitorTick(name, state, io)
      expect(loggedNow()).not.toContain(`[${name}] Ending session: switch`)
      expect(asked()).toEqual([])
      expect(child.exitCode).toBeNull()  // still running
      expect(sent).toEqual([])
    })

    test('files that are not a configured project or default are deleted and ignored', async () => {
      const child = liveSession()
      const state = launched('fresh', withProjects())
      for (const bad of ['nope', 'Work', 'x'.repeat(40), 'work.bak']) ask(bad)
      await monitorTick(name, state, io)
      expect(asked()).toEqual([])
      expect(loggedNow()).not.toContain(`[${name}] Ending session: switch`)
      expect(child.exitCode).toBeNull()  // still running
    })

    test('a pin restored after a fresh launch that never became ready is parked under its own project, never put back under another', async () => {
      const state = launched('fresh', withProjects())
      state.pendingWake = undefined
      state.freshRetried = true  // the pinned launch died; the fresh one did too, before it was ready
      state.readyAt = undefined
      const defaultsPin = JSON.stringify({ session_id: UUID, transcript_path: join(dir, 't.jsonl'), cwd: join(dir, 'project') })
      put('session.json.rejected', defaultsPin)
      ask('work')
      await ticks(state, 2)
      expect(readFileSync(join(run(), 'pins', 'default.json'), 'utf8')).toBe(defaultsPin)
      expect(JSON.parse(readFileSync(join(run(), 'session.json'), 'utf8')).reset).toBe(true)
      expect(existsSync(join(run(), 'session.json.rejected'))).toBe(false)
      expect(here()).toBe('work')
    })

    test('a request for default is honoured when the file still names a project that is no longer configured', async () => {
      const child = liveSession()
      const state = launched('fresh', withProjects())
      put('project', 'removed\n')
      ask('default')
      await monitorTick(name, state, io)
      await child.exited
      expect(loggedNow()).toContain(`[${name}] Ending session: switch`)
    })

    test('with several valid requests, the most recently modified one wins and all are cleared', async () => {
      const state = newState(withProjects())
      state.status = 'idle'
      ask('work'); ask('play')
      utimesSync(join(run(), 'switch', 'work'), new Date(hourAgo), new Date(hourAgo))
      await ticks(state)
      expect(here()).toBe('play')
      expect(asked()).toEqual([])
      expect(sent).toEqual([switchedMessage('play', play)])
    })

    test('lets /new win over a switch for the session, then switches first and resets the project it reaches, with one notice', async () => {
      const child = liveSession()
      const state = launched('fresh', withProjects())
      state.pendingWake = undefined
      ask('work'); put('new')
      await monitorTick(name, state, io)
      await child.exited
      expect(loggedNow()).toContain(`[${name}] Ending session: new`)
      await ticks(state, 2)
      expect(here()).toBe('work')
      expect(JSON.parse(readFileSync(join(run(), 'session.json'), 'utf8')).reset).toBe(true)
      expect(existsSync(join(run(), 'new'))).toBe(false)
      expect(sent).toEqual([switchedMessage('work', work)])
    })

    test('a request the session left behind is honoured when the bot is found idle', async () => {
      const state = newState(withProjects())
      state.status = 'idle'
      listing = []
      ask('play')
      await ticks(state, 2)
      expect(here()).toBe('play')
      expect(sent).toEqual([switchedMessage('play', play)])
    })

    test('is honoured when the daemon connects at start-up, and once only across connect and the monitor', async () => {
      const state = newState(withProjects())
      ask('work')
      const client = { login: async () => {}, destroy: () => {} } as any
      const deps = { createClient: () => client, isRegistered: () => true, notify: async (m: string) => { sent.push(m) } }
      await connectBot(name, state, deps)
      state.status = 'idle'
      await ticks(state, 2)
      state.status = 'idle'
      await connectBot(name, state, deps)
      expect(here()).toBe('work')
      expect(sent).toEqual([switchedMessage('work', work)])
    })

    // One request, one notice: nothing may fire while a launch is in progress.
    for (const request of ['new', 'switch'] as const) {
      test(`a ${request} request is left alone while a launch is in progress, by the monitor and by connect`, async () => {
        const state = newState(withProjects())
        state.status = 'spawning'
        if (request === 'new') put('new'); else ask('work')
        listing = []
        await ticks(state, 2)
        const client = { login: async () => { throw new Error('must not connect') }, destroy: () => {} } as any
        await connectBot(name, state, { createClient: () => client, isRegistered: () => true, notify: async m => { sent.push(m) } })
        expect(sent).toEqual([])
        expect(request === 'new' ? existsSync(join(run(), 'new')) : asked()).toBeTruthy()
        expect(here()).toBe('default')
      })

      test(`a ${request} request found at start-up gives one notice across connect and the next ticks`, async () => {
        const state = newState(withProjects())
        if (request === 'new') { pinNow(); put('new') } else ask('work')
        const client = { login: async () => {}, destroy: () => {} } as any
        const deps = { createClient: () => client, isRegistered: () => true, notify: async (m: string) => { sent.push(m) } }
        await connectBot(name, state, deps)
        state.status = 'idle'
        listing = []
        await ticks(state, 3)
        state.status = 'idle'
        await connectBot(name, state, deps)
        expect(sent).toHaveLength(1)
      })
    }
  })

  describe('ending a session', () => {
    const pid = 999_999
    let kill: ReturnType<typeof spyOn<typeof process, 'kill'>>
    beforeEach(() => {
      writeFileSync(lock(), `${pid}\n`)
      kill = spyOn(process, 'kill').mockImplementation(() => true)
    })
    afterEach(() => { kill.mockRestore() })
    const signals = () => kill.mock.calls.filter(([, signal]) => signal !== 0)

    test('signals the PID when the screen is there', async () => {
      const state = launched()
      put('sleep')
      await ticks(state)
      expect(signals()).toEqual([[pid, 'SIGTERM']])
      expect(existsSync(lock())).toBe(false)
    })

    test('only drops the lock, whatever the reason, when the screen is gone', async () => {
      const state = launched('pinned')
      listing = [`124.claude-${name}0`]
      put('sleep')
      await ticks(state)
      expect(signals()).toEqual([])
      expect(existsSync(lock())).toBe(false)
      expect(existsSync(join(run(), 'sleep'))).toBe(false)
      expect(logged()).toContain(`Stale lock: PID ${pid} is alive`)
      await ticks(state)
      expect(connects).toBe(1)
      expect(sent).toEqual([])
    })

    test('does nothing while the listing cannot be trusted, and decides again on the next tick', async () => {
      const state = launched('pinned')
      put('failure.json', '{"error_type":"authentication_failed"}')
      put('sleep')
      listing = null
      await ticks(state, 3)
      expect(signals()).toEqual([])
      expect(existsSync(lock())).toBe(true)
      expect(existsSync(join(run(), 'sleep'))).toBe(true)
      expect(state).toMatchObject({ expectReady: true, pendingWake: wake })
      rmSync(join(run(), 'sleep'))
      await ticks(state)
      // The notice does not wait for the kill; the failure stays to be acted on.
      expect(state.failureHandledAt).toBeUndefined()
      expect(sent).toHaveLength(1)
      listing = [`124.claude-${name}`]
      await ticks(state)
      expect(signals()).toEqual([[pid, 'SIGTERM']])
      expect(sent).toHaveLength(1)
      expect(state).toMatchObject({ expectReady: false, pendingWake: undefined })
    })

    test('says it is waiting: at the first skip and every hundredth in a row', async () => {
      const state = launched()
      const line = `Cannot list screen sessions — not ending ${name} (sleep) yet`
      const count = () => logged().split(line).length - 1
      const before = count()  // the log is shared with earlier tests
      put('sleep')
      listing = null
      await ticks(state)
      expect(count() - before).toBe(1)
      await ticks(state, 98)
      expect(count() - before).toBe(1)
      await ticks(state)
      expect(count() - before).toBe(2)
      await ticks(state, 100)
      expect(count() - before).toBe(3)
      // A listing that works ends the run: the next failure is a first one again.
      rmSync(join(run(), 'sleep'))
      listing = [`124.claude-${name}`]
      await ticks(state, 5)
      put('sleep')
      listing = null
      await ticks(state)
      expect(count() - before).toBe(4)
    })

    // The screen is only captured every fifth tick, so a skipped kill must not
    // wait for the next one.
    test('looks at the screen again at once after skipping a kill it called for', async () => {
      const state = launched()
      pinNow()
      screenText = "You've hit your limit\n /rate-limit-options"
      const answers = [listing, listing, null]  // two screen checks, then the kill-time check
      const flaky = { ...io, listScreenIds: () => answers.length ? answers.shift()! : listing }
      for (let i = 0; i < 10; i++) await monitorTick(name, state, flaky)
      expect(signals()).toEqual([])
      await monitorTick(name, state, flaky)
      expect(signals()).toEqual([[pid, 'SIGTERM']])
      expect(sent).toHaveLength(1)
    })

    test('keeps a session whose screen turns up again at the last moment', async () => {
      const state = launched()
      state.screenMisses = 2
      await ticks(state)
      expect(signals()).toEqual([])
      expect(existsSync(lock())).toBe(true)
      expect(state.screenMisses).toBe(0)
    })
  })

  test('notes the session PID and id for status.json, and forgets them when it ends', async () => {
    const child = liveSession()
    const state = launched()
    pinNow()
    utimesSync(join(run(), 'session.json'), new Date(hourAgo), new Date(hourAgo))
    await ticks(state)
    expect(state.sessionPid).toBe(child.pid)
    expect(state.sessionId).toBeUndefined()  // that pin is an earlier session's
    pinNow()
    await ticks(state)
    expect(state.sessionId).toBe(UUID)
    rmSync(lock())
    await ticks(state)
    expect([state.sessionPid, state.sessionId]).toEqual([undefined, undefined])
  })

  // The hook prints the file and deletes it; deleting it here could beat the hook.
  test('keeps the pending DM at readiness, and wake.txt is left to the hook', async () => {
    liveSession()
    const state = launched()
    put('wake.txt', 'x')
    await ticks(state)
    expect(state.readyAt).toBeUndefined()
    expect(state.pendingWake).toEqual(wake)
    put('ready')
    await ticks(state)
    expect(state.readyAt).toBeGreaterThan(0)
    expect(state.pendingWake).toEqual(wake)
    expect(existsSync(join(run(), 'wake.txt'))).toBe(true)
    put('stopped-at')  // only arms the idle timeout
    await ticks(state)
    expect(state.pendingWake).toEqual(wake)
    put('turn-ended')
    await ticks(state)
    expect(state.pendingWake).toBeUndefined()
  })

  test('a ready file older than the launch does not make the session ready, nor does a pin', async () => {
    liveSession()
    put('ready')
    utimesSync(join(run(), 'ready'), new Date(hourAgo), new Date(hourAgo))
    const state = launched('pinned')
    pinNow()
    await ticks(state)
    expect(state.readyAt).toBeUndefined()
  })

  // A hook without jq writes no pin; its sessions must not look dead.
  test('a session that reported ready without a pin ends quietly', async () => {
    const state = launched('pinned')
    put('ready')
    put('turn-ended')
    await ticks(state)
    expect(state.status).toBe('idle')
    expect(connects).toBe(1)
    expect(sent).toEqual([])
  })

  const lost = () => renderMessage('wake_lost', { label: 'Test Tick' })

  test('reports a session that touched ready and died before answering', async () => {
    const state = launched()
    put('ready')
    await ticks(state)
    expect(sent).toEqual([lost()])
  })

  test('reports a first turn that failed just before the session died', async () => {
    const state = launched()
    put('ready')
    put('turn-ended')
    put('failure.json', '{"error_type":"server_error"}')
    await ticks(state)
    expect(sent).toEqual([renderMessage('failure_exited', { label: 'Test Tick', type: 'server_error' }), lost()])
  })

  test('reports a lost wake every time, and every message that comes with a kill', async () => {
    const state = launched('continue')
    await ticks(state)
    markLaunched(state, Date.now() - 1000, 'continue', wake)
    await ticks(state)
    expect(sent).toEqual([lost(), lost()])

    // File times advance in steps of milliseconds on Linux: two failures this close would look like one.
    let failures = 0
    const twice = async (arrange: () => void, n: number) => {
      sent = []
      for (let i = 0; i < 2; i++) {
        rmSync(join(run(), 'failure.json'), { force: true })
        liveSession()
        markLaunched(state, Date.now() - 1000, 'fresh', wake)
        arrange()
        const at = new Date(Date.now() + 50 * ++failures)
        if (existsSync(join(run(), 'failure.json'))) utimesSync(join(run(), 'failure.json'), at, at)
        await ticks(state, n)
      }
      return sent.length
    }
    expect(await twice(() => put('failure.json', '{"error_type":"authentication_failed"}'), 1)).toBe(2)
    screenText = 'Quick safety check\n Yes, I trust this folder'
    expect(await twice(() => {}, 5)).toBe(2)
    screenText = "You've hit your limit\n /rate-limit-options"
    expect(await twice(() => pinNow(), 10)).toBe(2)
    screenText = ''
    // A failure notice that answers a pending wake is not throttled either.
    expect(await twice(() => { put('turn-ended'); put('failure.json', '{"error_type":"billing_error"}') }, 1)).toBe(2)
  })

  // The real hook, run as the settings file runs it.
  test('the Stop hook answers the pending DM, with background work still running', async () => {
    const sentinelDir = process.env.SENTINEL_DIR!
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), join(sentinelDir, 'bot-hook.sh'))
    liveSession()
    const state = launched()
    const settings = buildBotSettings({ sentinelDir, botName: name, approval: false })
    const command = (settings.hooks.Stop as any[])[0].hooks[0].command
    expect(asSessionHook(lock(), () => spawnSync('bash', ['-c', command], { input: '{"background_tasks":[{}]}' })).status).toBe(0)
    await ticks(state)
    expect(existsSync(join(run(), 'stopped-at'))).toBe(false)
    expect(state.pendingWake).toBeUndefined()
  })

  // turn-ended also fires for a failed turn: the notice is all the owner gets.
  test('tells the owner when the waking turn fails, whatever was sent before', async () => {
    const sentinelDir = process.env.SENTINEL_DIR!
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), join(sentinelDir, 'bot-hook.sh'))
    const settings = buildBotSettings({ sentinelDir, botName: name, approval: false })
    const command = (settings.hooks.StopFailure as any[]).find(e => e.matcher === 'rate_limit').hooks[0].command
    const notice = renderMessage('failure_rate_limit', { label: 'Test Tick' })
    for (const ago of [10 * 60_000, 10_000]) {  // also inside the burst guard
      sent = []
      liveSession()
      const state = launched()
      state.notifiedAt = { failure_rate_limit: Date.now() - ago }
      expect(asSessionHook(lock(), () => spawnSync('bash', ['-c', command], { input: '{}' })).status).toBe(0)
      await ticks(state, 2)
      expect(sent).toEqual([notice])
      expect(state.pendingWake).toBeUndefined()
    }
  })

  test('stops counting a DM as pending after 30 minutes', async () => {
    const state = newState()
    markLaunched(state, Date.now() - 29 * 60_000, 'fresh', wake)
    put('ready')
    await ticks(state)
    expect(sent).toEqual([lost()])

    sent = []
    liveSession()
    markLaunched(state, Date.now() - 30 * 60_000, 'fresh', wake)
    await ticks(state)
    expect(state.pendingWake).toBeUndefined()
    rmSync(lock())
    await ticks(state)
    expect(sent).toEqual([])
    expect(connects).toBe(2)
  })

  test('throttles other failures, each type on its own', async () => {
    liveSession()
    const state = launched()
    state.pendingWake = undefined
    const fail = async (type: string) => {
      state.failureHandledAt = 0
      put('failure.json', JSON.stringify({ error_type: type }))
      await ticks(state)
    }
    for (const type of ['server_error', 'server_error', 'invalid_request', 'invalid_request']) await fail(type)
    expect(sent).toEqual(['server_error', 'invalid_request'].map(type => renderMessage('failure_other', { label: 'Test Tick', type })))
    // One notice per failed turn: only a burst of them is held back.
    for (const [age, total] of [[59_000, 2], [60_000, 3]]) {
      for (const key of Object.keys(state.notifiedAt!)) state.notifiedAt![key] = Date.now() - age
      await fail('server_error')
      expect(sent).toHaveLength(total)
    }
    expect(state.failureHandledAt).toBeGreaterThan(0)
  })

  test('a timeout that ends a session with the DM unanswered says it was lost', async () => {
    const child = liveSession()
    const state = newState({ timeout_hours: 0.0001 })
    markLaunched(state, Date.now() - 1000, 'fresh', wake)
    await ticks(state)
    await child.exited
    await ticks(state)
    expect(sent).toEqual([lost()])
  })

  // A bot may be quoting the prompt, this repository's own tests for instance.
  describe('the usage-limit prompt', () => {
    const prompt = "You've hit your limit\n /rate-limit-options"
    const written = (at: number) => utimesSync(join(dir, 't.jsonl'), new Date(at), new Date(at))
    const start = () => {
      const child = liveSession()
      const state = launched()
      screenText = prompt
      return { child, state }
    }

    test('ends nothing when seen once', async () => {
      const { state } = start()
      pinNow()
      await ticks(state, 9)
      expect(existsSync(lock())).toBe(true)  // the lock goes as soon as a session is ended
    })

    test('ends a session that shows it twice without writing its transcript', async () => {
      const { child, state } = start()
      put('ready')
      pinNow()
      await ticks(state, 10)
      await child.exited
      expect(logged()).toContain(`[${name}] Ending session: rate-limit`)
    })

    test('leaves a session that writes its transcript between the checks', async () => {
      const { child, state } = start()
      pinNow()
      for (let i = 1; i <= 4; i++) {
        written(hourAgo + i * 1000)
        await ticks(state, 5)
      }
      expect(existsSync(lock())).toBe(true)  // the lock goes as soon as a session is ended
      await ticks(state, 5)  // and now it has stopped writing
      await child.exited
    })

    test('starts over after a check that does not show it, but not after an unusable listing', async () => {
      const { child, state } = start()
      pinNow()
      await ticks(state, 5)
      screenText = ''
      await ticks(state, 5)
      screenText = prompt
      await ticks(state, 5)
      expect(existsSync(lock())).toBe(true)  // the lock goes as soon as a session is ended
      const here = listing
      listing = null
      await ticks(state, 5)
      listing = here
      await ticks(state, 5)
      await child.exited
    })
  })

  // The prompt's words in the answers of a session that is fine.
  describe('a screen that only quotes the usage-limit prompt', () => {
    const prompt = "You've hit your limit\n /rate-limit-options"
    const at = (path: string, ms: number) => utimesSync(path, new Date(ms), new Date(ms))
    const ready = () => {
      liveSession()
      const state = newState()
      markLaunched(state, hourAgo, 'fresh')
      put('ready')
      screenText = prompt
      return state
    }
    const turnEnded = (ms: number) => { put('turn-ended'); at(join(run(), 'turn-ended'), ms) }
    const failed = (type: string, ms: number) => {
      put('failure.json', JSON.stringify({ error_type: type }))
      at(join(run(), 'failure.json'), ms)
      turnEnded(ms)
    }
    const survives = async (state: any) => {
      await ticks(state, 15)
      expect(existsSync(lock())).toBe(true)
      expect(sent.filter(m => m.includes('limit prompt'))).toEqual([])
    }

    test('leaves an idle session alone after a clean turn', async () => {
      const state = ready()
      pinNow()
      at(join(dir, 't.jsonl'), hourAgo + 60_000)
      failed('rate_limit', hourAgo + 30_000)
      turnEnded(hourAgo + 60_000)
      await survives(state)
    })

    test('leaves a working session alone when there is no pin', async () => {
      const state = ready()
      await survives(state)
      turnEnded(hourAgo + 60_000)
      await survives(state)
    })

    test('ends a turn in progress whose transcript stays silent', async () => {
      const state = ready()
      pinNow()
      turnEnded(hourAgo + 60_000)
      at(join(dir, 't.jsonl'), hourAgo + 120_000)
      await ticks(state, 10)
      expect(existsSync(lock())).toBe(false)
    })

    // A session that has written no pin of its own: one started by hand, say.
    test('leaves alone a session whose only pin is an earlier one', async () => {
      pinNow()
      at(join(run(), 'session.json'), hourAgo - 60_000)
      at(join(dir, 't.jsonl'), hourAgo - 60_000)
      liveSession()
      const state = newState()
      markLaunched(state, hourAgo, 'fresh')
      screenText = prompt
      await survives(state)
    })

    test('leaves a session idle after a server error', async () => {
      const state = ready()
      pinNow()
      at(join(dir, 't.jsonl'), hourAgo + 60_000)
      failed('server_error', hourAgo + 60_000)
      await survives(state)
    })

    test('leaves a session that is writing again after a usage-limit failure', async () => {
      const state = ready()
      pinNow()
      failed('rate_limit', hourAgo + 60_000)
      for (let i = 1; i <= 4; i++) {
        at(join(dir, 't.jsonl'), hourAgo + 60_000 + i * 10_000)
        await ticks(state, 5)
      }
      expect(existsSync(lock())).toBe(true)
    })

    test('ends a session whose last turn failed on the usage limit, pin or not', async () => {
      const state = ready()
      failed('rate_limit', hourAgo + 60_000)
      await ticks(state, 10)
      expect(existsSync(lock())).toBe(false)
      expect(sent.filter(m => m.includes('limit prompt'))).toHaveLength(1)
    })

    // The real hook, run as the settings file runs it.
    test('reads the hook: a failed turn shares its time with turn-ended, a clean one is newer', async () => {
      const sentinelDir = process.env.SENTINEL_DIR!
      copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), join(sentinelDir, 'bot-hook.sh'))
      const hooks = buildBotSettings({ sentinelDir, botName: name, approval: false }).hooks as any
      const stopFailure = hooks.StopFailure.find((e: any) => e.matcher === 'rate_limit').hooks[0].command
      const hook = (command: string) => expect(asSessionHook(lock(), () => spawnSync('bash', ['-c', command], { input: '{}' })).status).toBe(0)
      const time = (file: string) => statSync(join(run(), file)).mtimeMs

      liveSession()
      const state = launched()
      screenText = prompt
      hook(stopFailure)
      expect(time('failure.json')).toBeGreaterThanOrEqual(time('turn-ended'))
      await new Promise(r => setTimeout(r, 50))
      hook(hooks.Stop[0].hooks[0].command)
      expect(time('turn-ended')).toBeGreaterThan(time('failure.json'))
      await survives(state)
      hook(stopFailure)
      await ticks(state, 10)
      expect(existsSync(lock())).toBe(false)
    })
  })

  describe('a failure recorded just before the session died', () => {
    const notice = (type = 'authentication_failed') => renderMessage('failure_exited', { label: 'Test Tick', type })
    const fail = (type = 'authentication_failed') => put('failure.json', JSON.stringify({ error_type: type }))
    const quiet = () => {
      const state = launched()
      state.pendingWake = undefined
      put('ready')
      return state
    }

    test('is still reported, once', async () => {
      const state = quiet()
      fail()
      await ticks(state, 3)
      expect(sent).toEqual([notice()])
      expect(state.failureHandledAt).toBeGreaterThan(0)
    })

    test('says the session has ended, whatever the type', async () => {
      const types = ['rate_limit', 'billing_error', 'model_not_found', 'account_on_hold', 'server_error']
      for (const type of types) {
        const state = quiet()
        fail(type)
        await ticks(state)
      }
      expect(sent).toEqual(types.map(type => notice(type)))
    })

    test('is not reported again once handled, nor from an earlier session or for a removed bot', async () => {
      let state = quiet()
      fail()
      state.failureHandledAt = Date.now() + 1000
      await ticks(state)
      state = quiet()
      utimesSync(join(run(), 'failure.json'), new Date(hourAgo), new Date(hourAgo))
      await ticks(state)
      state = quiet()
      fail()
      registered = false
      await ticks(state)
      expect(sent).toEqual([])
    })
  })

  describe('a notice whose kill has to wait', () => {
    const pid = 999_999
    const notice = (key: string) => renderMessage(key, { label: 'Test Tick', project: join(dir, 'project') })
    let kill: ReturnType<typeof spyOn<typeof process, 'kill'>>
    let alive: boolean
    beforeEach(() => {
      alive = true
      writeFileSync(lock(), `${pid}\n`)
      kill = spyOn(process, 'kill').mockImplementation(() => {
        if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
        return true
      })
    })
    afterEach(() => { kill.mockRestore() })
    const signals = () => kill.mock.calls.filter(([, signal]) => signal !== 0)
    const fatal = () => put('failure.json', '{"error_type":"authentication_failed"}')

    test('goes out at the first skip, and not again when the kill happens', async () => {
      const state = launched('pinned')
      put('ready')
      fatal()
      listing = null
      await ticks(state, 4)
      expect(sent).toEqual([notice('failure_authentication_failed')])
      expect(signals()).toEqual([])
      listing = [`124.claude-${name}`]
      await ticks(state, 2)
      expect(signals()).toEqual([[pid, 'SIGTERM']])
      expect(sent).toHaveLength(1)
    })

    test('is the only one when the session then dies by itself', async () => {
      const state = launched('pinned')
      fatal()
      listing = null
      await ticks(state, 2)
      alive = false
      await ticks(state, 2)
      expect(connects).toBe(1)
      expect(sent).toEqual([notice('failure_authentication_failed')])

      // The next session's own notice is not held back.
      alive = true
      writeFileSync(lock(), `${pid}\n`)
      markLaunched(state, Date.now() - 1000, 'fresh')
      rmSync(join(run(), 'failure.json'))
      fatal()
      utimesSync(join(run(), 'failure.json'), new Date(Date.now() + 1000), new Date(Date.now() + 1000))
      await ticks(state)
      expect(sent).toHaveLength(2)
    })

    test('goes out again if the prompt it was about went away and came back', async () => {
      const state = launched()
      screenText = 'Quick safety check\n Yes, I trust this folder'
      // Screen checks can list screens; the check before a kill cannot.
      let calls = 0
      const blind = { ...io, listScreenIds: () => state.tickCount! % 5 === 0 && calls++ % 2 === 0 ? listing : null }
      const run5 = async () => { for (let i = 0; i < 5; i++) await monitorTick(name, state, blind) }
      await run5()
      expect(sent).toEqual([notice('trust_prompt')])
      screenText = ''
      calls = 0
      await run5()
      await run5()
      screenText = 'Quick safety check\n Yes, I trust this folder'
      calls = 0
      await run5()
      await run5()
      expect(sent).toEqual([notice('trust_prompt'), notice('trust_prompt')])
      expect(signals()).toEqual([])
    })
  })

  describe('a bot removed from bots.json', () => {
    test('is not reconnected or told anything when its session ends', async () => {
      const state = launched('continue')
      registered = false
      await ticks(state)
      expect([connects, sent.length]).toEqual([0, 0])
    })

    test('is not relaunched', async () => {
      writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
      process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
      pinNow()
      const state = launched('pinned')
      registered = false
      await ticks(state)
      expect(existsSync(lock())).toBe(false)
      expect(connects).toBe(0)
      expect(readFileSync(join(run(), 'session.json'), 'utf8')).toContain(UUID)
    })

    test('has the relaunched session ended if it was removed during the launch', async () => {
      writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
      process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
      const state = launched('pinned')
      let checks = 0
      await monitorTick(name, state, { ...io, isRegistered: () => checks++ === 0 })
      expect(existsSync(lock())).toBe(false)
      expect(listScreenIds()!.filter(id => id.endsWith(`.claude-${name}`))).toEqual([])
      expect([connects, sent.length]).toEqual([0, 0])
    }, 20000)
  })

  describe('a rejected pin', () => {
    const rejected = () => join(run(), 'session.json.rejected')

    test('is deleted once a fresh session is ready', async () => {
      liveSession()
      const state = launched()
      writeFileSync(rejected(), 'old pin')
      put('ready')
      await ticks(state)
      expect(existsSync(rejected())).toBe(false)
    })

    test('is restored when the fresh session ends without ever being ready, even by the daemon', async () => {
      liveSession()
      const state = newState()
      markLaunched(state, Date.now() - 1000, 'fresh', wake, true)
      put('session.json', '{}')
      writeFileSync(rejected(), 'old pin')
      listing = [`124.claude-${name}`]
      screenText = 'Quick safety check\n Yes, I trust this folder'
      await ticks(state, 6)
      expect(connects).toBe(1)
      expect(readFileSync(join(run(), 'session.json'), 'utf8')).toBe('old pin')
      expect(existsSync(rejected())).toBe(false)
    })
  })

  test('adopting a session ignores the failures recorded before', async () => {
    liveSession()
    put('failure.json', '{"error_type":"authentication_failed"}')
    utimesSync(lock(), new Date(hourAgo), new Date(hourAgo))
    // Recorded during this session, before this daemon started.
    utimesSync(join(run(), 'failure.json'), new Date(hourAgo + 1000), new Date(hourAgo + 1000))
    const state = newState()
    adoptSession(name, state)
    expect(state).toMatchObject({ status: 'active', expectReady: false })
    expect(state.sessionStartedAt).toBeLessThan(Date.now() - 3_000_000)
    await ticks(state)
    expect(sent).toEqual([])
    expect(existsSync(lock())).toBe(true)
  })

  test('names the default model when a missing model is reported and none is configured', async () => {
    liveSession()
    const state = launched()
    put('failure.json', '{"error_type":"model_not_found"}')
    await ticks(state)
    expect(sent[0]).toContain("`Claude Code's default`")
  })

  test('/sleep ends the session, then reclaims without relaunching or complaining', async () => {
    const child = liveSession()
    const state = launched('pinned')
    put('sleep')
    await ticks(state)
    await child.exited
    expect(existsSync(join(run(), 'sleep'))).toBe(false)
    expect(logged()).toContain(`[${name}] Ending session: sleep`)
    await ticks(state)
    expect(connects).toBe(1)
    expect(sent).toEqual([])
    expect(state.status).toBe('idle')
    expect(state.pendingWake).toBeUndefined()
  })

  test('a trust prompt ends the session, keeps the pin and sends only that message', async () => {
    liveSession()
    put('session.json', 'the pin')
    const state = launched('pinned')
    listing = [`124.claude-${name}`]
    screenText = 'Quick safety check\n Yes, I trust this folder'
    await ticks(state, 6)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('workspace-trust')
    expect(sent[0]).toContain(join(dir, 'project'))
    expect(connects).toBe(1)
    expect(readFileSync(join(run(), 'session.json'), 'utf8')).toBe('the pin')
  })

  test('ignores a trust prompt text on the screen of a session that is ready', async () => {
    const child = liveSession()
    const state = launched()
    put('ready')
    listing = [`124.claude-${name}`]
    screenText = 'Quick safety check\n Yes, I trust this folder'
    await ticks(state, 5)
    expect(alive(child.pid)).toBe(true)
    expect(sent).toEqual([])
  })

  test('reports a failed turn once per cooldown and ignores one from an earlier session', async () => {
    const child = liveSession()
    const state = launched()
    put('failure.json', '{"error_type":"billing_error"}')
    utimesSync(join(run(), 'failure.json'), new Date(hourAgo), new Date(hourAgo))
    await ticks(state)
    expect(sent).toEqual([])
    put('failure.json', '{"error_type":"billing_error"}')
    await ticks(state, 2)
    expect(sent).toHaveLength(1)
    utimesSync(join(run(), 'failure.json'), new Date(Date.now() + 1000), new Date(Date.now() + 1000))
    await ticks(state)
    expect(sent).toHaveLength(1)
    expect(state.failureHandledAt).toBeGreaterThan(Date.now())
    expect(alive(child.pid)).toBe(true)
  })

  test('ignores a failure file it does not understand', async () => {
    liveSession()
    const state = launched()
    for (const text of ['nonsense', 'null', '{"error_type":"constructor"}']) {
      put('failure.json', text)
      await ticks(state)
    }
    expect(sent).toEqual([])
  })

  test('ends the session on an authentication failure', async () => {
    const child = liveSession()
    const state = launched()
    put('failure.json', '{"error_type":"authentication_failed"}')
    await ticks(state)
    await child.exited
    expect(sent).toEqual([renderMessage('failure_authentication_failed', { label: 'Test Tick' })])
  })

  test('applies an idle timeout written as text in bots.json', async () => {
    const child = liveSession()
    const state = newState({ idle_timeout_minutes: '1' })
    markLaunched(state, hourAgo, 'fresh')
    pinNow()
    utimesSync(join(dir, 't.jsonl'), new Date(hourAgo + 1000), new Date(hourAgo + 1000))
    put('stopped-at')
    utimesSync(join(run(), 'stopped-at'), new Date(hourAgo + 1000), new Date(hourAgo + 1000))
    await ticks(state)
    await child.exited
    expect(logged()).toContain(`[${name}] Ending session: idle`)
  })

  test('times out as idle a session whose conversation got only housekeeping after the last turn', async () => {
    const since = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
    const child = liveSession()
    const state = newState({ idle_timeout_minutes: 1 })
    markLaunched(state, hourAgo, 'fresh')
    pinNow()
    writeRecords(join(dir, 't.jsonl'), [turnRecord(hourAgo + 1000), ...HOUSEKEEPING])  // written now
    put('stopped-at')
    utimesSync(join(run(), 'stopped-at'), new Date(hourAgo + 1000), new Date(hourAgo + 1000))
    since.mark()
    await ticks(state)
    expect(since.read()).toContain(`[${name}] Ending session: idle`)
    await child.exited
  })

  test('times out as idle a session whose conversation was compacted after the last turn', async () => {
    const since = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
    const child = liveSession()
    const state = newState({ idle_timeout_minutes: 1 })
    markLaunched(state, hourAgo, 'fresh')
    pinNow()
    const lines = [turnRecord(hourAgo + 1000), ...compactionRecords(hourAgo + 56 * 60_000), ...HOUSEKEEPING]
    writeRecords(join(dir, 't.jsonl'), lines)  // written now
    put('stopped-at')
    utimesSync(join(run(), 'stopped-at'), new Date(hourAgo + 1000), new Date(hourAgo + 1000))
    since.mark()
    await ticks(state)
    expect(since.read()).toContain(`[${name}] Ending session: idle`)
    await child.exited
  })

  test('tells the owner when a launch dies before it is ready', async () => {
    const state = launched('continue')
    put('wake.txt', 'x')
    await ticks(state, 2)
    expect(existsSync(join(run(), 'wake.txt'))).toBe(false)  // never delivered to a later session
    expect(connects).toBe(1)
    expect(sent).toEqual([lost()])
    expect(logged()).not.toContain('wake-secret')
  })

  test('does not start a second tick while one is running', async () => {
    const state = launched('continue')
    await Promise.all([monitorTick(name, state, io), monitorTick(name, state, io)])
    expect(connects).toBe(1)
  })

  // No stubbed listing or capture: what real `screen` prints has to be understood.
  test('recognises a usage-limit prompt on a real screen and ends the session', async () => {
    writeFileSync(join(dir, 'fake-claude'),
      `#!/bin/bash\necho "You've hit your limit"\necho ' /rate-limit-options'\nexec sleep 30\n`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
    const state = newState()
    const startedAt = Date.now()
    const session = await spawnSession(name, state.config)
    expect(session).not.toBeNull()
    pids.push(session!.pid)
    markLaunched(state, startedAt, session!.resume)
    // Wait until screen has drawn the output.
    for (let i = 0; i < 50; i++) {
      const id = listScreenIds()?.find(id => id.endsWith(`.claude-${name}`))
      if (id && (await captureScreen(id))?.includes('/rate-limit-options')) break
      await new Promise(r => setTimeout(r, 100))
    }

    pinNow()  // a transcript that stays silent
    const real = { ...io, listScreenIds: () => listScreenIds(), captureScreen }
    // Two screen checks in a row are needed, and a capture can fail under load.
    const ended = `[${name}] Ending session: rate-limit`
    for (let i = 0; i < 40 && existsSync(lock()); i++) await monitorTick(name, state, real)
    expect(logged()).toContain(ended)
    expect(sent).toEqual([renderMessage('rate_limit_prompt', { label: 'Test Tick' })])
    expect(existsSync(lock())).toBe(false)
  }, 20000)

  // screen may still be writing when `-X hardcopy` returns, or may refuse it.
  test('captures the whole screen or nothing, without blocking while it waits', async () => {
    execFileSync('screen', ['-dmS', `claude-${name}`, 'bash', '-c', 'echo capture-me; exec sleep 60'])
    let id: string | undefined
    for (let i = 0; i < 50 && !(id && (await captureScreen(id))?.includes('capture-me')); i++) {
      await new Promise(r => setTimeout(r, 100))
      id = listScreenIds()?.find(id => id.endsWith(`.claude-${name}`))
    }
    let timerRan = false
    setTimeout(() => { timerRan = true }, 1)
    await captureScreen(id!)
    expect(timerRan).toBe(true)

    const captures: Array<string | null> = []
    for (let i = 0; i < 200; i++) captures.push(await captureScreen(id!))
    expect(captures.filter(text => text !== null && !text.includes('capture-me'))).toEqual([])  // never partial
    expect(captures.filter(text => text === null).length).toBeLessThanOrEqual(3)
  }, 60000)

  test('has no capture of a screen that is not there', async () => {
    expect(await captureScreen(`999999.claude-${name}`)).toBeNull()
  })

  // A capture that says nothing is no evidence either way.
  describe('an unusable capture', () => {
    const prompt = "You've hit your limit\n /rate-limit-options"
    /** Ticks through one screen check per entry, each capture being that entry. */
    const checks = async (state: any, ...captures: Array<string | null>) => {
      for (const text of captures) {
        for (let i = 0; i < 5; i++) await monitorTick(name, state, { ...io, captureScreen: async () => text })
      }
    }
    const start = () => {
      liveSession()
      const state = launched()
      pinNow()
      return state
    }

    test('does not count as the first sighting of the usage-limit prompt', async () => {
      const state = start()
      await checks(state, null, prompt)
      expect(existsSync(lock())).toBe(true)
    })

    test('does not forget an earlier sighting', async () => {
      const state = start()
      await checks(state, prompt, null)
      expect(existsSync(lock())).toBe(true)
      await checks(state, prompt)
      expect(existsSync(lock())).toBe(false)
    })

    test('leaves alone a notice already sent about a prompt, and the missing-screen count', async () => {
      const state = start()
      state.noticeSent = { key: 'trust_prompt' }
      state.screenMisses = 1
      await checks(state, null)
      expect(state.noticeSent).toEqual({ key: 'trust_prompt' })
      expect(state.screenMisses).toBe(0)  // the listing did show the screen
      await checks(state, '')
      expect(state.noticeSent).toBeUndefined()  // a blank screen is a real capture
    })
  })

  // The slow death the launch ladder cannot see: claude accepts the launch, then
  // fails to resume a second or two later.
  test('relaunches fresh, with the same DM, when a pinned session dies before it is ready', async () => {
    const transcript = join(dir, 't.jsonl')
    pinNow(transcript)
    // Left by an earlier session. Written just now, its sub-millisecond mtime
    // could still count as "since the launch".
    utimesSync(join(run(), 'session.json'), new Date(hourAgo), new Date(hourAgo))
    writeFileSync(join(dir, 'fake-claude'),
      `#!/bin/bash\ncase " $* " in *" --resume "*) sleep 2; rm -f '${run()}/wake.txt'; exit 1;; esac\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
    const state = newState()
    const startedAt = Date.now()
    const first = await spawnSession(name, state.config, wake)
    expect(first?.resume).toBe('pinned')
    markLaunched(state, startedAt, first!.resume, wake)
    for (let i = 0; i < 100 && alive(first!.pid); i++) await new Promise(r => setTimeout(r, 100))

    await ticks(state)
    const args = await recordedArgs(dir)
    pids.push(Number(readFileSync(lock(), 'utf8')))
    expect(args).not.toContain('--resume')
    expect(args).not.toContain('--continue')
    expect(args.at(-1)).toBe(WAKE_PROMPT)
    expect(readFileSync(join(run(), 'wake.txt'), 'utf8')).toBe(buildWakeFile(wake))
    expect(readFileSync(join(run(), 'session.json'), 'utf8').trim()).toBe('{}')
    expect(readFileSync(join(run(), 'session.json.rejected'), 'utf8')).toContain(UUID)
    expect(state).toMatchObject({ status: 'active', expectReady: true, launchedPinned: false, freshRetried: true, pendingWake: wake })
    expect(state.sessionStartedAt).toBeGreaterThan(startedAt)
    expect(connects).toBe(0)
    expect(sent).toEqual([])

    // If that one dies too, there is no third launch, and the conversation is not lost.
    process.kill(pids.at(-1)!, 'SIGKILL')
    for (let i = 0; i < 100 && alive(pids.at(-1)!); i++) await new Promise(r => setTimeout(r, 100))
    await ticks(state)
    expect(connects).toBe(1)
    expect(sent).toEqual([lost()])
    expect(readFileSync(join(run(), 'session.json'), 'utf8')).toContain(UUID)
    expect(existsSync(join(run(), 'session.json.rejected'))).toBe(false)
  }, 30000)

  test('reclaims and reports when the fresh relaunch does not come up either', async () => {
    writeFileSync(join(dir, 'fake-claude'), '#!/bin/bash\nexit 1\n', { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
    const state = launched('pinned')
    put('session.json', 'old pin')
    // Usually the launch itself fails. If the fake is still alive at the first
    // liveness check, a later tick finds it dead: the outcome is the same.
    for (let i = 0; i < 100 && !connects; i++) {
      await ticks(state)
      if (!connects) await new Promise(r => setTimeout(r, 100))
    }
    expect(readFileSync(join(run(), 'session.json'), 'utf8')).toBe('old pin')
    expect(connects).toBe(1)
    expect(state.status).toBe('idle')
    expect(sent).toEqual([lost()])
  }, 30000)
})
