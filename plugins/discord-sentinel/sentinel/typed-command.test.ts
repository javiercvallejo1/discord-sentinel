// /compact and /goal: from the owner's message to the line typed and the answer.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import {
  COMMAND_TIMEOUT_MS,
  handleWake,
  monitorTick,
  newBotState,
  renderMessage,
  runDirFor,
  typedRequest,
  typeCommand,
  wakingBot,
} from './sentinel.ts'
import { box, noteOf, pinConversation, putNote } from './test-helpers.ts'

describe('v26 what /compact and /goal ask for', () => {
  const ask = (name: 'compact' | 'goal', rest: string) => typedRequest('T', name, rest)
  const msg = (key: string, vars: Record<string, string> = {}) => ({ answer: renderMessage(key, { label: 'T', ...vars }) })

  test('something to type, the goal to show, or a refusal', () => {
    expect(ask('compact', '')).toEqual({ kind: 'compact', text: '' })
    expect(ask('compact', 'please')).toEqual(msg('compact_words'))
    expect(ask('goal', '')).toBe('show')
    expect(ask('goal', '\u200b\u0001')).toBe('show')
    for (const word of ['clear', 'Stop', 'off', 'reset', 'none', 'CANCEL']) expect(ask('goal', word)).toEqual({ kind: 'clear', text: '' })
    expect(ask('goal', 'clear the\nqueue')).toEqual({ kind: 'goal', text: 'clear the queue' })
    expect(ask('goal', 'é'.repeat(400))).toEqual({ kind: 'goal', text: 'é'.repeat(400) })
    expect(ask('goal', '漢'.repeat(200))).toEqual({ kind: 'goal', text: '漢'.repeat(200) })
    for (const long of ['x'.repeat(401), '漢'.repeat(201), '🎉'.repeat(201)]) expect(ask('goal', long)).toEqual(msg('goal_too_long', { max: '400' }))
  })
})

// The session is a real `sleep` named in the lock; the typing and Discord are fakes.
describe.skipIf(!process.env.SENTINEL_DIR)('v26 typed commands', () => {
  const name = `test-goal-${process.pid}`
  const OWNER = '100000000000000001'
  const CHAT = '200000000000000002'
  const MSG = '300000000000000003'
  const run = () => runDirFor(name)
  const lock = () => join(process.env.SENTINEL_DIR!, 'locks', `${name}.lock`)
  const msg = (key: string, vars: Record<string, string> = {}) => renderMessage(key, { label: 'G', ...vars })
  let sent: string[]
  let typed: string[]
  let answer: 'sent' | 'not-now'
  let pid: number
  let transcript: string
  let state: ReturnType<typeof newBotState>
  let goalFileWhenTyped: string | undefined
  const goalFile = () => join(run(), 'goal.json')
  const io = {
    listScreenIds: () => [`1.claude-${name}`],
    captureScreen: () => '',
    notify: async (message: string) => { sent.push(message) },
    connect: async (_: string, s: any) => { s.status = 'idle' },
    isRegistered: () => true,
    ownerId: () => OWNER,
    typeCommand: async (_: string, line: string) => {
      typed.push(line)
      goalFileWhenTyped = existsSync(goalFile()) ? readFileSync(goalFile(), 'utf8') : undefined
      return answer
    },
    reply: async (_: unknown, text: string) => { sent.push(text) },
    disconnect: async () => {},
    spawn: async () => null as any,
  }
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) await monitorTick(name, state, io) }
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000)
  const signal = (file: string, seconds: number, content = '') => {
    writeFileSync(join(run(), file), content)
    utimesSync(join(run(), file), ago(seconds), ago(seconds))
  }
  const turnOver = (seconds: number) => {
    utimesSync(transcript, ago(seconds), ago(seconds))
    signal('turn-ended', seconds)
    signal('stopped-at', seconds)
  }
  /** A command as the hook records it, in a turn that is now in flight. */
  const command = async (text: string) => {
    signal('command.json', 20, JSON.stringify({ chat_id: CHAT, message_id: MSG, user_id: OWNER, text }))
    await tick()
  }
  const record = (value: object) => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...value }) + '\n')
  const goalRecord = (attachment: object) => record({ type: 'attachment', attachment: { type: 'goal_status', ...attachment } })
  const compacted = () => record({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 117_000, postTokens: 35_000 } })
  /** As if that much time had passed. */
  const later = (ms: number) => {
    for (const c of [state.typed, state.clearing]) {
      if (c?.typedAt !== undefined) c.typedAt -= ms
      if (c?.dueAt !== undefined) c.dueAt -= ms
      if (c?.retryAt !== undefined) c.retryAt -= ms
    }
  }
  const running = () => existsSync(lock())

  beforeEach(() => {
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(dirname(lock()), { recursive: true })
    sent = []; typed = []; answer = 'sent'; goalFileWhenTyped = undefined
    transcript = pinConversation(name)
    const child = Bun.spawn(['sleep', '30'])
    pid = child.pid
    writeFileSync(lock(), `${pid}\n`)
    state = newBotState({ token: 't', label: 'G' })
    state.status = 'active'
    state.sessionStartedAt = Date.now() - 2 * 3_600_000
    turnOver(600)
  })
  afterEach(() => {
    try { process.kill(pid, 'SIGKILL') } catch {}
    rmSync(lock(), { force: true })
    rmSync(run(), { recursive: true, force: true })
  })

  test('/compact is typed once its turn has ended, and answered with the sizes', async () => {
    await command('/compact')
    expect(typed).toEqual([])
    expect(wakingBot(new Map([[name, state]]))).toBe(name)
    turnOver(1)
    await tick(2)
    expect(typed).toEqual(['/compact'])
    expect(sent).toEqual([])
    compacted()
    await tick(2)
    expect(sent).toEqual(['**G** compacted its conversation. It was at 117k of context; the conversation now takes 35k, plus the instructions and tools every session loads.'])
    expect(wakingBot(new Map([[name, state]]))).toBeUndefined()
  })

  test('while it compacts, nothing ends the session: not idleness, age, a setting or a note', async () => {
    await command('/compact')
    turnOver(1)
    await tick()
    state.config.idle_timeout_minutes = 1
    state.config.timeout_hours = 1  // The session is two hours old
    state.pendingCommand = { at: Date.now() - 300_000, chatId: CHAT, messageId: MSG, text: '/model opus', saved: { model: 'opus' } }
    writeFileSync(join(run(), 'dm-channel'), `${CHAT}\n`)
    putNote(run(), noteOf(1, { due: 1000 }))
    turnOver(120)
    await tick()
    expect(running()).toBe(true)
    compacted()
    await tick()
    turnOver(120)
    await tick()
    expect(running()).toBe(false)
  })

  for (const [rule, set] of [
    ['note', () => { writeFileSync(join(run(), 'dm-channel'), `${CHAT}\n`); putNote(run(), noteOf(1, { due: 1000 })) }],
    ['settings', () => { state.pendingCommand = { at: Date.now() - 300_000, chatId: CHAT, messageId: MSG, text: '/model opus', saved: { model: 'opus' } } }],
  ] as const) {
    test(`while it compacts, the ${rule} rule alone does not end the session either`, async () => {
      await command('/compact')
      turnOver(1)
      await tick()
      set()
      turnOver(120)
      await tick()
      expect(running()).toBe(true)
      compacted()
      await tick()
      turnOver(120)
      await tick()
      expect(running()).toBe(false)
    })
  }

  test('a line that splits on the screen at a character written as a line break is still typed whole', async () => {
    // The low byte of "《" is that of a line feed. Between the two rules the rows are joined.
    const screens = [box(''), box('/goal a《b')]
    const stuffed: string[] = []
    const real = {
      ...io,
      typeCommand: (id: string, line: string) => typeCommand(id, line, {
        list: () => `\t${id}\t(Detached)\n`,
        capture: async () => screens.length > 1 ? screens.shift()! : screens[0]!,
        stuff: (_: string, text: string) => { stuffed.push(text) },
        settle: async () => {},
      }),
    }
    await command('/goal a《b')
    turnOver(1)
    await monitorTick(name, state, real)
    expect(stuffed).toEqual(['/goal a《b ', '\r'])
  })

  test('asleep: /goal says so of an active goal', async () => {
    goalRecord({ met: false, sentinel: true, condition: 'ship it' })
    await asleep('/goal')
    expect(sent).toEqual(['**G** has a goal: ship it\nState: asleep; the goal carries on at the next message'])
  })

  test('a goal is left for the prompt hook, then typed, and confirmed by its own text', async () => {
    await command('/goal  ship\nit')
    turnOver(1)
    await tick()
    expect(typed).toEqual(['/goal ship it'])
    expect(JSON.parse(goalFileWhenTyped!)).toEqual({ line: '/goal ship it', chat_id: CHAT })
    goalRecord({ met: false, condition: 'an older goal' })
    await tick()
    expect(sent).toEqual([])
    goalRecord({ met: false, sentinel: true, condition: 'ship  it ' })
    await tick(2)
    expect(sent).toEqual([msg('goal_set')])
    expect(existsSync(goalFile())).toBe(false)  // Not left for a goal typed at the terminal
  })

  test('/goal clear is typed at once, and gives up a goal not yet typed', async () => {
    goalRecord({ met: false, sentinel: true, condition: 'old' })
    await command('/goal new one')
    await command('/goal stop')
    expect(typed).toEqual(['/goal clear'])
    expect(sent).toEqual([msg('command_replaced', { command: '/goal' })])
    goalRecord({ met: true, sentinel: true })
    await tick()
    expect(sent.at(-1)).toBe(msg('goal_cleared'))
  })

  test('/goal clear with no goal types nothing', async () => {
    await command('/goal clear')
    expect([typed, sent]).toEqual([[], [msg('goal_none')]])
  })

  test('one at a time: replaced until typed, then refused', async () => {
    await command('/goal one')
    await command('/compact')
    expect(sent).toEqual([msg('command_replaced', { command: '/goal' })])
    turnOver(1)
    await tick()
    await command('/goal two')
    expect(sent.at(-1)).toBe(msg('command_busy', { command: '/compact' }))
    expect(typed).toEqual(['/compact'])
  })

  test('says so, once, when it cannot be typed or shows nothing in 10 minutes', async () => {
    answer = 'not-now'
    await command('/goal one')
    turnOver(1)
    await tick(2)
    expect([typed.length, existsSync(goalFile())]).toEqual([1, false])
    later(COMMAND_TIMEOUT_MS)
    await tick(2)
    expect(sent).toEqual([msg('command_not_typed', { command: '/goal' })])
    sent = []; answer = 'sent'
    await command('/compact')
    turnOver(1)
    await tick()
    later(COMMAND_TIMEOUT_MS)
    await tick(2)
    expect(sent).toEqual([msg('command_unconfirmed', { command: '/compact' })])
    await command('/goal two')
    turnOver(1)
    await tick()
    later(COMMAND_TIMEOUT_MS)
    await tick()
    expect([sent.at(-1), existsSync(goalFile())]).toEqual([msg('command_unconfirmed', { command: '/goal' }), false])
  })

  test('/goal and /status say that a goal is paused', async () => {
    goalRecord({ met: false, sentinel: true, condition: 'ship it' })
    record({ type: 'system', subtype: 'informational', content: 'Goal paused after 10 checks without progress' })
    await command('/goal')
    expect(sent.at(-1)).toBe('**G** has a goal: ship it\nState: paused; any message to the bot carries it on')
    await command('/status')
    expect(sent.at(-1)).toContain('\nGoal: ship it (paused; any message to the bot carries it on)')
  })

  test('says it was not done when the session ends first', async () => {
    await command('/goal one')
    process.kill(pid, 'SIGKILL')
    rmSync(lock())
    await tick()
    expect(sent).toEqual([msg('command_lost', { command: '/goal' })])
    expect(state.typed).toBeUndefined()
  })

  test('/goal and /status show the goal', async () => {
    await command('/goal')
    expect(sent.at(-1)).toBe(msg('goal_none'))
    goalRecord({ met: false, sentinel: true, condition: 'ship it' })
    goalRecord({ met: false, condition: 'ship it', reason: 'tests fail' })
    await command('/goal')
    expect(sent.at(-1)).toBe('**G** has a goal: ship it\nState: active\nLast check: tests fail')
    await command('/status')
    expect(sent.at(-1)).toContain('\nGoal: ship it')
    goalRecord({ met: true, condition: 'ship it', reason: 'done', iterations: 2 })
    await command('/goal')
    expect(sent.at(-1)).toBe('**G** has a goal: ship it\nState: met after 2 turns\nLast check: done')
    expect(typed).toEqual([])
  })

  const dm = (content: string) => ({ channel_id: CHAT, id: MSG, author: { id: OWNER, username: 'owner' }, content, attachments: [] })
  const asleep = async (content: string, spawn = io.spawn) => {
    state = newBotState({ token: 't', label: 'G' })
    sent = []
    await handleWake(name, state, dm(content), { ...io, spawn })
  }

  test('asleep: /compact and /goal clear start nothing', async () => {
    await asleep('/compact')
    expect(sent).toEqual([msg('compact_asleep')])
    await asleep('/goal clear')
    expect(sent).toEqual([msg('goal_none')])
    goalRecord({ met: false, sentinel: true, condition: 'ship it' })
    await asleep('/goal cancel')
    expect(sent).toEqual([msg('goal_asleep_clear')])
    expect(state.status).toBe('idle')
  })

  test('asleep: /goal wakes the bot with the text, and owes the goal', async () => {
    let woken: string | undefined
    await asleep('/goal ship it', async (_: string, __: unknown, wake: any) => { woken = wake.content; return { pid, resume: 'pinned' } as any })
    expect(woken).toBe('ship it')
    expect(state.typed).toMatchObject({ kind: 'goal', text: 'ship it', chatId: CHAT, messageId: MSG })
  })

  test('asleep: the goal is still owed after a fresh relaunch', async () => {
    let launches = 0
    const spawn = async () => { launches++; return { pid, resume: 'pinned' } as any }
    await asleep('/goal ship it', spawn)
    rmSync(lock())
    await monitorTick(name, state, { ...io, spawn })
    expect([launches, state.typed?.text, sent.filter(m => m.includes('/goal'))]).toEqual([2, 'ship it', []])
  })

  test('asleep: a fresh relaunch that fails too says the goal was not set, once', async () => {
    let launches = 0
    const spawn = async () => ++launches === 1 ? { pid, resume: 'pinned' } as any : null
    await asleep('/goal ship it', spawn)
    rmSync(lock())
    await monitorTick(name, state, { ...io, spawn })
    await monitorTick(name, state, { ...io, spawn })
    expect([launches, state.status, state.typed]).toEqual([2, 'idle', undefined])
    expect(sent.filter(m => m.includes('/goal'))).toEqual([msg('command_lost', { command: '/goal' })])
  })

  test('asleep: a failed launch says the goal was not set', async () => {
    await asleep('/goal ship it')
    expect(sent).toContain(msg('command_lost', { command: '/goal' }))
    expect(state.typed).toBeUndefined()
  })
})
