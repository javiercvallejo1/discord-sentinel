// /take and /back sent to an awake bot: they wait for its work to end.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import {
  type Taken,
  forgetSessionList,
  monitorTick,
  newBotState,
  projectSessionsDir,
  readTaken,
  renderMessage,
  runDirFor,
  sessionsAnswer,
  takeOnDisk,
} from './sentinel.ts'
import { pinConversation } from './test-helpers.ts'

const OWNER = '100000000000000001'
const CHAT = '200000000000000002'
const MSG = '300000000000000003'
const ORIGINAL = '00000000-0000-4000-8000-000000000001'
const NOW = Date.now()

describe.skipIf(!process.env.SENTINEL_DIR)('/take and /back to an awake bot', () => {
  const name = `test-take-awake-${process.pid}`
  const run = () => runDirFor(name)
  const lock = () => join(process.env.SENTINEL_DIR!, 'locks', `${name}.lock`)
  let root: string
  let desk: string
  let claudeDir: string
  let sent: string[]
  let replyTo: unknown[]
  let pid: number
  let transcript: string
  let state: ReturnType<typeof newBotState>
  let agents: unknown[]
  const sessions = () => ({
    runAgents: async () => JSON.stringify(agents), botPids: () => new Set<number>(), tmpDirs: [join(root, 'scratch')], claudeDir, now: () => NOW,
  })
  const io = () => ({
    listScreenIds: () => [`1.claude-${name}`],
    captureScreen: () => '',
    notify: async (message: string, _: unknown, to?: unknown) => { sent.push(message); replyTo.push(to) },
    connect: async (_: string, s: any) => { s.status = 'idle' },
    isRegistered: () => true,
    ownerId: () => OWNER,
    take: { sessions: sessions(), bots: () => [[name, state]] as any },
  })
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) await monitorTick(name, state, io()) }
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000)
  const stamp = (path: string, seconds: number) => utimesSync(path, ago(seconds), ago(seconds))
  const signal = (file: string, seconds: number, content = '') => {
    writeFileSync(join(run(), file), content)
    stamp(join(run(), file), seconds)
  }
  const turnOver = (seconds: number) => {
    stamp(transcript, seconds)
    signal('turn-ended', seconds)
    signal('stopped-at', seconds)
  }
  const command = (text: string, seconds = 20) => {
    signal('command.json', seconds, JSON.stringify({ at: ago(seconds).toISOString(), chat_id: CHAT, message_id: MSG, user_id: OWNER, text }))
    stamp(transcript, seconds)
  }
  const running = () => existsSync(lock())
  const msg = (key: string, vars: Record<string, string> = {}) => renderMessage(key, { label: 'W', ...vars })
  const target = (): Taken => {
    const dir = projectSessionsDir(desk, claudeDir)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${ORIGINAL}.jsonl`)
    writeFileSync(path, JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60_000).toISOString(), message: { content: [{ type: 'text', text: 'the end' }] } }) + '\n')
    return { sessionId: ORIGINAL, name: 'architecture', cwd: desk, transcriptPath: path, permissionMode: 'bypass', at: NOW }
  }
  /** The list as the owner saw it. */
  const listed = async () => {
    const t = target()
    agents = [{ pid: 4001, cwd: desk, kind: 'interactive', startedAt: NOW, sessionId: ORIGINAL, name: 'architecture', status: 'idle' }]
    await sessionsAnswer(name, sessions())
    return t
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'test-take-awake-'))
    desk = join(root, 'desk'); mkdirSync(desk)
    claudeDir = join(root, 'claude')
    forgetSessionList(name)
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(dirname(lock()), { recursive: true })
    sent = []; replyTo = []; agents = []
    transcript = pinConversation(name)
    const child = Bun.spawn(['sleep', '30'])
    pid = child.pid
    writeFileSync(lock(), `${pid}\n`)
    state = newBotState({ token: 't', label: 'W' })
    state.status = 'active'
    state.sessionStartedAt = Date.now() - 2 * 3_600_000
    turnOver(60)
  })
  afterEach(() => {
    try { process.kill(pid, 'SIGKILL') } catch {}
    rmSync(lock(), { force: true })
    rmSync(run(), { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })

  test('/take says at once that it waits, ends the session when its work is over, then takes and answers', async () => {
    await listed()
    command('/take 1', 20)
    await tick()
    expect(sent).toEqual([msg('take_later', { text: '' })])
    expect([running(), readTaken(name)]).toEqual([true, null])
    turnOver(2)
    await tick()
    expect(running()).toBe(true)  // not yet 5 seconds idle
    turnOver(6)
    await tick()
    expect(running()).toBe(false)
    await tick(3)
    await new Promise(r => setTimeout(r, 50))
    expect(state.status).toBe('idle')
    expect(readTaken(name)).toMatchObject({ sessionId: ORIGINAL })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('**architecture**')
    expect(sent[1]).toContain('> the end')
    expect(replyTo).toEqual([{ chatId: CHAT, messageId: MSG }, { chatId: CHAT, messageId: MSG }])
    expect(state.pendingTake).toBeUndefined()
  })

  test('words after the command are not carried over, and the owner is told', async () => {
    await listed()
    command('/take 1 do the thing', 20)
    await tick()
    expect(sent[0]).toBe(msg('take_later', { text: msg('take_later_text') }))
    turnOver(6)
    await tick(4)
    await new Promise(r => setTimeout(r, 50))
    expect(sent.at(-1)).toContain(msg('take_text_dropped'))
  })

  test('a request that cannot work is refused at once, and nothing waits', async () => {
    command('/take 1', 20)
    await tick()
    expect(sent).toEqual([msg('take_no_list')])
    expect(state.pendingTake).toBeUndefined()
    sent = []
    command('/back', 20)
    await tick()
    expect(sent).toEqual([msg('back_none')])
    turnOver(6)
    await tick()
    expect(running()).toBe(true)
  })

  test('without an idle moment in 10 minutes it says so, and drops the request', async () => {
    await listed()
    command('/take 1', 590)
    for (const file of ['stopped-at', 'turn-ended']) rmSync(join(run(), file))
    await tick()
    expect(sent).toEqual([msg('take_later', { text: '' })])
    state.pendingTake!.at -= 11_000
    await tick(2)
    expect(sent.at(-1)).toBe(msg('take_expired'))
    expect([running(), state.pendingTake, readTaken(name)]).toEqual([true, undefined, null])
  })

  test('a session that ends by itself first still gets the take', async () => {
    await listed()
    command('/take 1', 20)
    await tick()
    process.kill(pid, 'SIGKILL')
    rmSync(lock(), { force: true })
    await tick(3)
    await new Promise(r => setTimeout(r, 50))
    expect(readTaken(name)).not.toBeNull()
  })

  test('/back to an awake bot on a take returns it once its work is over', async () => {
    const t = await listed()
    takeOnDisk(name, t, undefined, { sentinelDir: process.env.SENTINEL_DIR })
    transcript = t.transcriptPath
    turnOver(60)
    command('/back', 20)
    await tick()
    expect(sent).toEqual([msg('take_later', { text: '' })])
    turnOver(6)
    await tick(4)
    await new Promise(r => setTimeout(r, 50))
    expect(readTaken(name)).toBeNull()
    expect(sent.at(-1)).toContain('back on its own conversation')
  })

  test('/new on a take (the model touches new) returns first, says so, and starts a new conversation', async () => {
    const t = await listed()
    takeOnDisk(name, t, undefined, { sentinelDir: process.env.SENTINEL_DIR })
    transcript = t.transcriptPath
    turnOver(60)
    writeFileSync(join(run(), 'new'), '')
    await tick(4)
    expect(readTaken(name)).toBeNull()
    expect(state.status).toBe('idle')
    expect(sent[0]).toBe(msg('take_left', { name: 'architecture', last: '' }))
    expect(sent).toContain(msg('new_done'))
  })
})
