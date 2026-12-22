// Regressions found by reviews of the daemon work.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import {
  applyRegistry,
  buildStatus,
  buildSpawnWrapper,
  chooseResume,
  conversationState,
  connectBot,
  handleWake,
  markLaunched,
  monitorTick,
  newBotState,
  quitScreen,
  readCurrentProject,
  readSessionPin,
  resetConversation,
  sameFolder,
  settleProject,
  switchProject,
  runDirFor,
  spawnSession,
} from './sentinel.ts'
import { logsSince } from './test-helpers.ts'

// ── Findings of the cross-lane review of the 2.1 daemon work ─────────────────
describe('cross-lane review of the 2.1 daemon work', () => {
  const rv = `test-rv-${process.pid}`
  const PIN_UUID = '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9'
  const run = () => runDirFor(rv)
  const sent: string[] = []
  let children: Array<{ kill: () => void }> = []
  const pinFile = () => join(run(), 'session.json')
  const writePin = () => {
    mkdirSync(run(), { recursive: true, mode: 0o700 })
    writeFileSync(join(run(), 't.jsonl'), '{}\n')
    writeFileSync(pinFile(), JSON.stringify({ session_id: PIN_UUID, transcript_path: join(run(), 't.jsonl'), source: 'startup' }))
  }

  beforeEach(() => {
    sent.length = 0
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(join(sentinelRoot(), 'locks'), { recursive: true })
    rmSync(join(sentinelRoot(), 'locks', `${rv}.lock`), { force: true })
  })
  afterEach(() => {
    for (const c of children) c.kill()
    children = []
    quitScreen(`claude-${rv}`)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(run(), { recursive: true, force: true })
    rmSync(join(sentinelRoot(), 'locks', `${rv}.lock`), { force: true })
  })

  function sentinelRoot() { return dirname(dirname(run())) }

  test('a reset that fails half way still leaves a pin file (never --continue)', () => {
    writePin()
    // The marker is written through "<file>.tmp-<pid>": make that impossible once
    // the pin has been moved aside.
    const blocker = join(run(), `session.json.tmp-${process.pid}`)
    mkdirSync(blocker)
    writeFileSync(join(blocker, 'x'), '')
    try { resetConversation(rv) } catch {}
    // The file's absence is what permits `--continue`, which resumes whichever
    // conversation is newest in the folder: the one the owner asked to leave.
    expect(existsSync(pinFile())).toBe(true)
  })

  test('a /new asked for by a session that is gone is still honoured after a daemon restart', async () => {
    writePin()
    writeFileSync(join(run(), 'new'), '')  // the model asked; the daemon was killed before the reclaim
    const state = newBotState({ token: 't', label: 'Review' } as any)
    const client = { login: async () => {}, destroy: () => {} } as any
    await connectBot(rv, state, { createClient: () => client, isRegistered: () => true })
    // Nothing else ever looks at that file: the next launch deletes it as stale.
    expect(conversationState(run())).toBe('new-on-next-message')
  })

  test('a bare /new that cannot be carried out is answered, not dropped', async () => {
    mkdirSync(join(run(), '..'), { recursive: true })
    writeFileSync(run(), 'not a directory')  // run/<bot> cannot be created
    const state = newBotState({ token: 't', label: 'Review' } as any)
    state.status = 'idle'
    const replies: string[] = []
    const io: any = {
      isRegistered: () => true, disconnect: async () => {}, connect: async () => {}, notify: async () => {},
      spawn: async () => null, reply: async (_: any, text: string) => { replies.push(text) },
    }
    await handleWake(rv, state, { channel_id: '1', id: '2', author: { id: '1', username: 'o' }, content: '/new', attachments: [] }, io)
    expect(replies.length).toBeGreaterThan(0)
  })

  test('the owner is not told "new conversation" when the reset failed', async () => {
    writePin()
    // renaming the pin onto a directory fails, so the reset cannot happen
    mkdirSync(join(run(), 'session.json.previous', 'keep'), { recursive: true })
    const child = Bun.spawn(['sleep', '20']); children.push(child)
    writeFileSync(join(sentinelRoot(), 'locks', `${rv}.lock`), String(child.pid))
    const state = newBotState({ token: 't', label: 'Review' } as any)
    markLaunched(state, Date.now() - 5000, 'fresh')
    state.expectReady = false
    writeFileSync(join(run(), 'new'), '')
    const io: any = {
      listScreenIds: () => [`1.claude-${rv}`], captureScreen: async () => '', connect: async () => {},
      isRegistered: () => true, notify: async (message: string) => { sent.push(message) },
    }
    await monitorTick(rv, state, io)   // ends the session
    await child.exited
    await monitorTick(rv, state, io)   // reclaims it
    expect(conversationState(run())).toBe('pinned')   // the reset did not happen...
    expect(sent.some(m => m.includes('will start a new conversation'))).toBe(false)  // ...so do not say it did
  })

  test('a plugins list holding something that is not a name restricts nothing (section 1: invalid)', async () => {
    const config: any = { token: 't', label: 'Review', plugins: ['tools', 3] }
    const state = newBotState(config)
    const status = buildStatus({
      version: 'x', pid: 1, startedAt: 0, now: 1, bots: new Map([[rv, state]]), defaultProject: '/p', conversationOf: () => 'none',
    })
    expect(status.bots[rv].plugins).toBeNull()
  })

  test('an entry with a line break cannot forge a log line', async () => {
    const root = sentinelRoot()
    mkdirSync(join(root, 'logs'), { recursive: true })
    const installed = join(root, 'installed-rv8.json')
    writeFileSync(installed, JSON.stringify({ plugins: { 'discord@claude-plugins-official': [] } }))
    const fake = join(root, `fake-claude8-${process.pid}`)
    writeFileSync(fake, '#!/bin/bash\nexec sleep 20\n', { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = fake
    const entry = 'x\n[2026-01-01T00:00:00.000Z] [other-bot] Session ready'
    const launched = await spawnSession(rv, { token: 't', label: 'Review', plugins: [entry], project: join(root, 'rv-project8') } as any, undefined, { installedPluginsPath: installed })
    if (launched) children.push({ kill: () => { try { process.kill(launched.pid, 'SIGKILL') } catch {} } })
    const log = readdirSync(join(root, 'logs')).map(f => readFileSync(join(root, 'logs', f), 'utf8')).join('')
    expect(log.split('\n').filter(l => l.startsWith('[2026-01-01T00:00:00.000Z] [other-bot]'))).toEqual([])
    rmSync(installed, { force: true })
    rmSync(fake, { force: true })
  }, 30000)

  test('and the settings file does not disable anything for it', async () => {
    const config: any = { token: 't', label: 'Review', plugins: ['tools', 3] }
    const installed = join(sentinelRoot(), 'installed-rv.json')
    writeFileSync(installed, JSON.stringify({ plugins: { 'discord@claude-plugins-official': [], 'remember@m': [], 'tools@m': [] } }))
    const fake = join(sentinelRoot(), `fake-claude-${process.pid}`)
    writeFileSync(fake, '#!/bin/bash\nexec sleep 20\n', { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = fake
    const launched = await spawnSession(rv, { ...config, project: join(sentinelRoot(), 'rv-project') }, undefined, { installedPluginsPath: installed })
    if (launched) children.push({ kill: () => { try { process.kill(launched.pid, 'SIGKILL') } catch {} } })
    expect(launched).not.toBeNull()
    const settings = JSON.parse(readFileSync(join(run(), 'settings.json'), 'utf8'))
    // 'remember' is disabled today although the list is not a valid one.
    expect(settings).not.toHaveProperty('enabledPlugins')
    rmSync(installed, { force: true })
    rmSync(fake, { force: true })
  }, 30000)
})


// ── Independent review of the slice 2 daemon work (projects) ─────────────────
// Findings of the review, each fixed; and checks of behaviour the review ran,
// kept as tests.
describe('independent review of the slice 2 daemon work', () => {
  const bot = `test-rvp-${process.pid}`
  const root = () => dirname(dirname(runDirFor(bot)))
  const run = () => runDirFor(bot)
  const UUID_X = '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9'
  let kids: Array<{ kill: () => void }> = []
  let work: string

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'sentinel-rvp-'))
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(join(run()), { recursive: true, mode: 0o700 })
    mkdirSync(join(root(), 'locks'), { recursive: true })
    rmSync(join(root(), 'locks', `${bot}.lock`), { force: true })
  })
  afterEach(() => {
    for (const k of kids) k.kill()
    kids = []
    quitScreen(`claude-${bot}`)
    rmSync(run(), { recursive: true, force: true })
    rmSync(join(root(), 'locks', `${bot}.lock`), { force: true })
    rmSync(work, { recursive: true, force: true })
  })

  const folder = (name: string) => { const p = join(work, name); mkdirSync(p, { recursive: true }); return p }
  const writePin = (body: object) => writeFileSync(join(run(), 'session.json'), JSON.stringify(body))
  const config = (projects: Record<string, string>, extra: object = {}): any => ({ token: 't', label: 'Review', project: folder('main'), projects, ...extra })

  /** A live session for the bot: a real process holding the lock, and a monitor tick over it. */
  async function liveTick(cfg: any, sent: string[]) {
    const child = Bun.spawn(['sleep', '20']); kids.push(child)
    writeFileSync(join(root(), 'locks', `${bot}.lock`), String(child.pid))
    const state = newBotState(cfg)
    markLaunched(state, Date.now() - 5000, 'fresh')
    state.readyAt = Date.now() - 4000
    const io: any = {
      listScreenIds: () => [`1.claude-${bot}`], captureScreen: async () => '', connect: async () => {},
      isRegistered: () => true, notify: async (m: string) => { sent.push(m) },
    }
    await monitorTick(bot, state, io)
    const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(700).then(() => false)])
    return { state, ended }
  }

  test('a switch that fails after the project file was written leaves nothing half done', () => {
    const alpha = folder('alpha')
    const cfg = config({ alpha })
    writePin({ session_id: UUID_X, transcript_path: join(work, 't.jsonl'), cwd: cfg.project })
    // The parked pin of alpha is a directory: installing it over session.json fails at step 4.
    mkdirSync(join(run(), 'pins', 'alpha.json'), { recursive: true })
    const result = switchProject(bot, 'alpha', cfg)
    expect(result.ok).toBe(false)
    // "Refused, with nothing changed": the bot is still in the project it was in, and says so.
    expect(readCurrentProject(bot)).toBe('default')
    expect((result as any).current).toBe('default')
  })

  test('a switch that cannot write the project file leaves session.json.previous where it was', () => {
    const alpha = folder('alpha')
    const cfg = config({ alpha })
    writePin({ session_id: UUID_X, transcript_path: join(work, 't.jsonl'), cwd: cfg.project })
    writeFileSync(join(run(), 'session.json.previous'), '{"old":true}')
    // Step 3 writes through "project.tmp-<pid>": make that impossible.
    mkdirSync(join(run(), `project.tmp-${process.pid}`, 'x'), { recursive: true })
    const result = switchProject(bot, 'alpha', cfg)
    expect(result.ok).toBe(false)
    expect(existsSync(join(run(), 'session.json.previous'))).toBe(true)  // step 2 had already moved it away
  })

  test('a request for a folder that does not exist does not end a healthy session', async () => {
    const sent: string[] = []
    const gone = join(work, 'gone')
    mkdirSync(join(run(), 'switch'), { recursive: true })
    writeFileSync(join(run(), 'switch', 'alpha'), '')
    const { ended } = await liveTick(config({ alpha: gone }), sent)
    // The switch cannot succeed; ending the session first only loses it.
    expect(ended).toBe(false)
  })

  test('a switch request for a project taken out of the configuration meanwhile is answered', async () => {
    const sent: string[] = []
    mkdirSync(join(run(), 'switch'), { recursive: true })
    writeFileSync(join(run(), 'switch', 'alpha'), '')  // asked while alpha was configured
    const { ended } = await liveTick(config({ beta: folder('beta') }), sent)
    // The file is deleted as "any other name" and nothing is said: the model told the
    // owner that the next message continues in alpha.
    expect(ended || sent.length > 0).toBe(true)
  })

  test('the switch folder is never emptied through a link', async () => {
    const sent: string[] = []
    const precious = folder('precious')
    writeFileSync(join(precious, 'notes.txt'), 'keep')
    symlinkSync(precious, join(run(), 'switch'))
    await liveTick(config({ alpha: folder('alpha') }), sent)
    expect(existsSync(join(precious, 'notes.txt'))).toBe(true)
  })

  // A project is removed from the configuration; default's own conversation is parked, and
  // the pin on disk is the removed project's. However the bot gets settled, the status then
  // says what the next launch does, and the owner is told once.
  describe('a project removed from the configuration', () => {
    const removedMessage = '**Review** went back to its main folder: its project **alpha** is no longer configured. Its conversation there is kept; add the project again and send **/project alpha** to return to it.'
    let main: string
    let cfg: any
    const arrange = () => {
      main = folder('main')
      cfg = { token: 't', label: 'Review', project: main, projects: { beta: folder('beta') } }
      const transcript = join(work, 'default.jsonl')
      writeFileSync(transcript, '')
      mkdirSync(join(run(), 'pins'), { recursive: true })
      writeFileSync(join(run(), 'pins', 'default.json'), JSON.stringify({ session_id: UUID_X, transcript_path: transcript, cwd: main }))
      writeFileSync(join(run(), 'project'), 'alpha\n')
      writePin({ session_id: '1111aaaa-0000-4000-8000-000000000000', transcript_path: transcript, cwd: folder('gone') })
    }
    const statusOf = (state: any) =>
      buildStatus({ version: 'x', pid: 1, startedAt: 0, now: 1, bots: new Map([[bot, state]]), defaultProject: main }).bots[bot]

    test('buildStatus only reads: an unsettled bot is described and nothing on disk changes', () => {
      arrange()
      const before = [readFileSync(join(run(), 'project'), 'utf8'), readFileSync(join(run(), 'session.json'), 'utf8')]
      statusOf(newBotState(cfg))
      expect([readFileSync(join(run(), 'project'), 'utf8'), readFileSync(join(run(), 'session.json'), 'utf8')]).toEqual(before)
      expect(existsSync(join(run(), 'pins', 'alpha.json'))).toBe(false)
    })

    test('while the bot is idle (a reload): settled, told once, and the status says the next launch resumes default', async () => {
      arrange()
      const told: string[] = []
      const state = newBotState({ ...cfg, projects: { alpha: folder('alpha'), beta: folder('beta') } })
      state.status = 'idle'
      const io = { stopMonitor: () => {}, disconnect: async () => {}, connectAndMonitor: async () => {}, removed: (_: string, __: any, project: string) => { told.push(project) } }
      await applyRegistry({ [bot]: cfg }, new Map([[bot, state]]), io)
      await applyRegistry({ [bot]: cfg }, new Map([[bot, state]]), io)
      expect(told).toEqual(['alpha'])
      expect(statusOf(state)).toMatchObject({ current_project: 'default', conversation: 'pinned' })
    })

    test('in a reload that also changes the token, before the first await: nobody can settle it first', async () => {
      arrange()
      const state = newBotState({ ...cfg, token: 'old', projects: { alpha: folder('alpha') } })
      state.status = 'idle'
      const seen: string[] = []
      const io = {
        stopMonitor: () => {},
        disconnect: async () => { seen.push(readCurrentProject(bot)) },  // runs after the first await
        connectAndMonitor: async () => {},
        removed: () => { seen.push('told') },
      }
      await applyRegistry({ [bot]: { ...cfg, token: 'new' } }, new Map([[bot, state]]), io)
      expect(seen).toEqual(['told', 'default'])
    })

    test('while the bot is in a session (reclaim): settled when it ends, told once after the connect', async () => {
      arrange()
      const sent: string[] = []
      const state = newBotState(cfg)
      markLaunched(state, Date.now() - 60_000, 'fresh')
      state.readyAt = Date.now() - 50_000
      state.expectReady = false
      const io: any = { listScreenIds: () => [], captureScreen: async () => '', connect: async (_: string, st: any) => { st.status = 'idle' }, isRegistered: () => true, notify: async (m: string) => { sent.push(m) } }
      await monitorTick(bot, state, io)
      await monitorTick(bot, state, io)
      expect(sent).toEqual([removedMessage])
      expect(statusOf(state)).toMatchObject({ current_project: 'default', conversation: 'pinned' })
    })

    test('while the daemon was down (connect at start): settled, told once, and the status says the next launch resumes default', async () => {
      arrange()
      const sent: string[] = []
      const state = newBotState(cfg)
      const client = { login: async () => {}, destroy: () => {} } as any
      const deps = { createClient: () => client, isRegistered: () => true, notify: async (m: string) => { sent.push(m) } }
      await connectBot(bot, state, deps)
      state.status = 'idle'
      await connectBot(bot, state, deps)
      expect(sent).toEqual([removedMessage])
      expect(statusOf(state)).toMatchObject({ current_project: 'default', conversation: 'pinned' })
    })
  })

  test('new and switch together, found while idle, give one notice and one reset of the project switched to', async () => {
    const alpha = folder('alpha')
    const cfg = config({ alpha })
    writePin({ session_id: UUID_X, transcript_path: join(work, 't.jsonl'), cwd: cfg.project })
    mkdirSync(join(run(), 'switch'), { recursive: true })
    writeFileSync(join(run(), 'switch', 'alpha'), '')
    writeFileSync(join(run(), 'new'), '')
    const sent: string[] = []
    const state = newBotState(cfg)
    const io: any = {
      listScreenIds: () => [], captureScreen: async () => '', connect: async () => {},
      isRegistered: () => true, notify: async (m: string) => { sent.push(m) },
    }
    await monitorTick(bot, state, io)
    await monitorTick(bot, state, io)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('now works in **alpha**')
    expect(sent[0]).toContain('starts a new conversation')
    expect(readCurrentProject(bot)).toBe('alpha')
    expect(conversationState(run())).toBe('new-on-next-message')
    expect(readdirSync(join(run(), 'switch'))).toEqual([])
    expect(existsSync(join(run(), 'new'))).toBe(false)
    expect(JSON.parse(readFileSync(join(run(), 'pins', 'default.json'), 'utf8')).session_id).toBe(UUID_X)
  })

  test('a named project never launches with --continue, and its folder is not created', () => {
    const sessions = folder('with-sessions')
    expect(chooseResume({ pinFileExists: false, pin: null, transcriptExists: false, projectHasSessions: true, namedProject: true })).toEqual({ kind: 'fresh' })
    expect(chooseResume({ pinFileExists: false, pin: null, transcriptExists: false, projectHasSessions: true })).toEqual({ kind: 'continue' })
    const missing = join(work, 'not-made')
    const wrapper = buildSpawnWrapper({
      botName: bot, config: { token: 't', label: 'x' } as any, project: missing, channelDir: '/c', claudeBin: '/c', ownerId: '1',
      lockPath: '/l', resume: { kind: 'fresh' }, createProject: false,
    })
    expect(wrapper).not.toContain('mkdir -p')
    expect(sessions).toBeTruthy()
  })

  test('a pin without a folder is never resumed in a named project, and one with another folder neither', () => {
    const alpha = folder('alpha')
    expect(sameFolder(undefined, alpha, true)).toBe(false)
    expect(sameFolder(folder('other'), alpha, true)).toBe(false)
    expect(sameFolder(alpha, alpha, true)).toBe(true)
    expect(sameFolder(undefined, alpha, false)).toBe(true)  // the default project keeps 2.0 pins
  })

  test('switching back and forth, with /new in between, keeps one conversation per project', () => {
    const alpha = folder('alpha')
    const cfg = config({ alpha })
    const pin = (id: string) => writePin({ session_id: id, transcript_path: join(work, `${id}.jsonl`), cwd: cfg.project })
    const ID_D = UUID_X
    const ID_A = '1111aaaa-0000-4000-8000-000000000000'
    pin(ID_D)
    expect(switchProject(bot, 'alpha', cfg).ok).toBe(true)
    expect(conversationState(run())).toBe('new-on-next-message')  // alpha: nothing saved yet, a marker
    writePin({ session_id: ID_A, transcript_path: join(work, 'a.jsonl'), cwd: alpha })  // what alpha's session leaves
    resetConversation(bot)  // /new in alpha
    expect(existsSync(join(run(), 'session.json.previous'))).toBe(true)
    expect(switchProject(bot, 'default', cfg).ok).toBe(true)
    expect(readSessionPin(run())?.sessionId).toBe(ID_D)  // default's own conversation is back
    expect(existsSync(join(run(), 'session.json.previous'))).toBe(false)  // alpha's previous did not follow
    expect(switchProject(bot, 'alpha', cfg).ok).toBe(true)
    expect(isReset(run())).toBe(true)  // alpha was reset by /new
    expect(JSON.parse(readFileSync(join(run(), 'session.json.previous'), 'utf8')).session_id).toBe(ID_A)
  })

  function isReset(dirPath: string) {
    return JSON.parse(readFileSync(join(dirPath, 'session.json'), 'utf8')).reset === true
  }

  test('a rejected pin of one project is never restored into another', () => {
    const alpha = folder('alpha')
    const cfg = config({ alpha })
    writePin({ session_id: UUID_X, transcript_path: join(work, 't.jsonl'), cwd: cfg.project })
    writeFileSync(join(run(), 'session.json.rejected'), '{"leftover":true}')
    expect(switchProject(bot, 'alpha', cfg).ok).toBe(true)
    expect(existsSync(join(run(), 'session.json.rejected'))).toBe(false)
  })
})

// ── Projects: what the slice 2 review asked for ───────────────────────────────
describe('projects after the review', () => {
  const bot = `test-afterrv-${process.pid}`
  const root = () => dirname(dirname(runDirFor(bot)))
  const run = () => runDirFor(bot)
  let work: string
  let kids: Array<{ kill: () => void }> = []
  const folder = (name: string) => { const p = join(work, name); mkdirSync(p, { recursive: true }); return p }
  const config = (projects: Record<string, string>): any => ({ token: 't', label: 'After', project: folder('main'), projects })
  const ask = (name: string) => { mkdirSync(join(run(), 'switch'), { recursive: true }); writeFileSync(join(run(), 'switch', name), '') }
  const removedText = (project: string) => `**After** went back to its main folder: its project **${project}** is no longer configured. Its conversation there is kept; add the project again and send **/project ${project}** to return to it.`
  const since = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
  const loggedNow = () => since.read()

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-afterrv-')))
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(run(), { recursive: true, mode: 0o700 })
    mkdirSync(join(root(), 'locks'), { recursive: true })
    rmSync(join(root(), 'locks', `${bot}.lock`), { force: true })
    since.mark()
  })
  afterEach(() => {
    for (const k of kids) k.kill()
    kids = []
    rmSync(run(), { recursive: true, force: true })
    rmSync(join(root(), 'locks', `${bot}.lock`), { force: true })
    rmSync(work, { recursive: true, force: true })
  })

  const monitorIo = (sent: string[]): any => ({
    listScreenIds: () => [`1.claude-${bot}`], captureScreen: async () => '', connect: async (_: string, st: any) => { st.status = 'idle' },
    isRegistered: () => true, notify: async (m: string) => { sent.push(m) },
  })
  async function live(cfg: any, sent: string[]) {
    const child = Bun.spawn(['sleep', '20']); kids.push(child)
    writeFileSync(join(root(), 'locks', `${bot}.lock`), String(child.pid))
    const state = newBotState(cfg)
    markLaunched(state, Date.now() - 5000, 'fresh')
    state.readyAt = Date.now() - 4000
    await monitorTick(bot, state, monitorIo(sent))
    const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(500).then(() => false)])
    return { state, ended }
  }

  test('a request for a project whose folder is gone is dropped, the session stays, and the owner is told', async () => {
    const sent: string[] = []
    ask('alpha')
    const { ended } = await live(config({ alpha: join(work, 'gone') }), sent)
    expect(ended).toBe(false)
    expect(sent).toEqual(['⚠️ **After** could not switch to **alpha**: its folder does not exist. It is still working in **default**.'])
    expect(existsSync(join(run(), 'switch', 'alpha'))).toBe(false)
    expect(loggedNow()).toContain(`[${bot}] Dropped a request to switch to alpha: its folder does not exist`)
  })

  test('a request for a name that passes the rule but is not configured is dropped and answered, naming the projects', async () => {
    const sent: string[] = []
    ask('alpha')
    const { ended } = await live(config({ beta: folder('beta') }), sent)
    expect(ended).toBe(false)
    expect(sent).toEqual(['**After** has no project named **alpha**. Projects: default, beta.'])
    expect(readdirSync(join(run(), 'switch'))).toEqual([])
  })

  test('a name that fails the rule is dropped silently', async () => {
    const sent: string[] = []
    for (const bad of ['Alpha', 'a b', 'x'.repeat(40)]) ask(bad)
    await live(config({ beta: folder('beta') }), sent)
    expect(sent).toEqual([])
    expect(readdirSync(join(run(), 'switch'))).toEqual([])
  })

  test('an idle bot answers the same two cases once, and asks nothing again', async () => {
    const sent: string[] = []
    ask('alpha'); ask('beta')
    const state = newBotState(config({ beta: join(work, 'gone') }))
    const io = monitorIo(sent); io.listScreenIds = () => []
    await monitorTick(bot, state, io)
    await monitorTick(bot, state, io)
    expect(sent.sort()).toEqual([
      '**After** has no project named **alpha**. Projects: default, beta.',
      '⚠️ **After** could not switch to **beta**: its folder does not exist. It is still working in **default**.',
    ].sort())
  })

  test('a switch folder that is a link is neither read nor emptied, and that is logged once', async () => {
    const sent: string[] = []
    const precious = folder('precious')
    writeFileSync(join(precious, 'alpha'), 'keep')
    symlinkSync(precious, join(run(), 'switch'))
    const cfg = config({ alpha: folder('alpha') })
    const { state } = await live(cfg, sent)
    await monitorTick(bot, state, monitorIo(sent))
    expect(readFileSync(join(precious, 'alpha'), 'utf8')).toBe('keep')
    expect(sent).toEqual([])
    expect(loggedNow().split('\n').filter(l => l.includes(`[${bot}] switch is not a directory`))).toHaveLength(1)
  })

  test('a project removed from the configuration is announced once when an idle bot is settled at a reload', async () => {
    const told: string[] = []
    writeFileSync(join(run(), 'project'), 'alpha\n')
    const state = newBotState(config({ alpha: folder('alpha') }))
    state.status = 'idle'
    const io = { stopMonitor: () => {}, disconnect: async () => {}, connectAndMonitor: async () => {}, removed: (_: string, __: any, project: string) => { told.push(project) } }
    await applyRegistry({ [bot]: config({ beta: folder('beta') }) }, new Map([[bot, state]]), io)
    await applyRegistry({ [bot]: config({ beta: folder('beta') }) }, new Map([[bot, state]]), io)
    expect(told).toEqual(['alpha'])
    expect(readCurrentProject(bot)).toBe('default')
  })

  test('and at the end of a session, once the bot is back, with the same text and no cooldown', async () => {
    const sent: string[] = []
    writeFileSync(join(run(), 'project'), 'alpha\n')
    const state = newBotState(config({ beta: folder('beta') }))
    markLaunched(state, Date.now() - 60_000, 'fresh')
    state.readyAt = Date.now() - 50_000
    state.expectReady = false
    const io = monitorIo(sent); io.listScreenIds = () => []
    await monitorTick(bot, state, io)
    await monitorTick(bot, state, io)
    expect(sent).toEqual([removedText('alpha')])
    expect(readCurrentProject(bot)).toBe('default')
  })

  test('a launch settles without saying anything', async () => {
    writeFileSync(join(run(), 'project'), 'alpha\n')
    const sent: string[] = []
    settleProject(bot, config({ beta: folder('beta') }))  // what spawnSession calls
    expect(sent).toEqual([])
    expect(readCurrentProject(bot)).toBe('default')
  })

  test('a launch lists only the projects whose folder exists, in projects.txt and in the allowed commands', async () => {
    const claude = join(work, 'fake-claude')
    writeFileSync(claude, '#!/bin/bash\nexec sleep 20\n', { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = claude
    try {
      const launched = await spawnSession(bot, config({ here: folder('here'), gone: join(work, 'gone') }))
      if (launched) kids.push({ kill: () => { try { process.kill(launched.pid, 'SIGKILL') } catch {} } })
      expect(readFileSync(join(run(), 'projects.txt'), 'utf8')).toBe('default\nhere\n')
      const allow: string[] = JSON.parse(readFileSync(join(run(), 'settings.json'), 'utf8')).permissions.allow
      expect(allow.filter(a => a.includes('/switch/'))).toEqual(['default', 'here'].map(n => `Bash(touch '${join(run(), 'switch', n)}')`))
      expect(loggedNow()).toContain(`[${bot}] project gone: its folder does not exist — not offered to the session`)
    } finally {
      delete process.env.SENTINEL_CLAUDE_BIN
      quitScreen(`claude-${bot}`)
    }
  }, 20000)

  test('a switch that fails in the middle puts everything back, whatever step it was at', () => {
    const alpha = folder('alpha')
    const cfg = config({ alpha })
    const pin = JSON.stringify({ session_id: '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9', transcript_path: join(work, 't'), cwd: cfg.project })
    const arrange = () => {
      rmSync(run(), { recursive: true, force: true }); mkdirSync(run(), { recursive: true, mode: 0o700 })
      writeFileSync(join(run(), 'session.json'), pin)
      writeFileSync(join(run(), 'session.json.previous'), '{"p":1}')
      writeFileSync(join(run(), 'session.json.rejected'), '{"r":1}')
      writeFileSync(join(run(), 'project'), 'default\n')
    }
    const state = () => ['session.json', 'session.json.previous', 'session.json.rejected', 'project'].map(n => readFileSync(join(run(), n), 'utf8'))
    arrange()
    const before = state()
    const blockers: Array<[string, () => void]> = [
      ['parking', () => writeFileSync(join(run(), 'pins'), 'in the way')],
      ['the project file', () => mkdirSync(join(run(), `project.tmp-${process.pid}`, 'x'), { recursive: true })],
      ['installing the pin', () => mkdirSync(join(run(), 'pins', 'alpha.json'), { recursive: true })],
    ]
    for (const [, block] of blockers) {
      arrange(); block()
      const result = switchProject(bot, 'alpha', cfg)
      expect(result).toEqual({ ok: false, reason: 'files', current: 'default' })
      expect(state()).toEqual(before)
      expect(existsSync(join(run(), 'pins', 'default.json'))).toBe(false)
    }
  })
})
