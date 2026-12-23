// /new and /project requests are reported and never lost.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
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
import { join } from 'path'
import {
  conversationState,
  connectBot,
  handleWake,
  monitorTick,
  newBotState,
  renderMessage,
  resetConversation,
  runDirFor,
  spawnSession,
} from './sentinel.ts'
import { UUID, hasScreen, recordedArgs, recordAndStay, quitAndKill } from './test-helpers.ts'

describe('a reset that fails is reported', () => {
  const rv = `test-failed-${process.pid}`
  const run = () => runDirFor(rv)
  const data = (content: string) => ({ channel_id: '1', id: '2', author: { id: '1', username: 'o' }, content, attachments: [] })
  let replies: string[]
  let spawned: number
  const io: any = {
    isRegistered: () => true, disconnect: async () => {}, connect: async () => {}, notify: async () => {},
    spawn: async () => { spawned++; return null }, reply: async (_: any, text: string) => { replies.push(text) },
  }
  beforeEach(() => { replies = []; spawned = 0; rmSync(run(), { recursive: true, force: true }) })
  afterEach(() => { rmSync(run(), { recursive: true, force: true }) })
  const blocked = () => { mkdirSync(join(run(), '..'), { recursive: true }); writeFileSync(run(), 'not a directory') }
  const failed = renderMessage('new_failed', { label: 'Review' })

  test('says so in words that match the failure', () => {
    expect(failed).toBe('⚠️ **Review** could not start a new conversation: its saved conversation file could not be replaced. Nothing changed. Run /doctor.')
  })

  test('a bare /new says it failed, not that it worked', async () => {
    blocked()
    await handleWake(rv, newBotState({ token: 't', label: 'Review' }), data('/new'), io)
    expect(replies).toEqual([failed])
  })

  test('/new with text says it failed and does not wake the bot or start a cooldown', async () => {
    blocked()
    const state = newBotState({ token: 't', label: 'Review' })
    await handleWake(rv, state, data('/new hello'), io)
    expect(replies).toEqual([failed])
    expect([spawned, state.status, state.lastWakeAt]).toEqual([0, 'idle', undefined])
  })

  test('a failed reset leaves no temporary file behind, and the pin where it was', () => {
    mkdirSync(run(), { recursive: true })
    const pin = JSON.stringify({ session_id: UUID, transcript_path: '/t.jsonl' })
    writeFileSync(join(run(), 'session.json'), pin)
    mkdirSync(join(run(), 'session.json.previous', 'keep'), { recursive: true })
    expect(() => resetConversation(rv)).toThrow()
    expect(readFileSync(join(run(), 'session.json'), 'utf8')).toBe(pin)
    expect(readdirSync(run()).sort()).toEqual(['session.json', 'session.json.previous'])
  })

  test('a reset that works replaces the pin in one rename, whatever .previous held before', () => {
    mkdirSync(run(), { recursive: true })
    writeFileSync(join(run(), 'session.json'), 'new pin')
    writeFileSync(join(run(), 'session.json.previous'), 'older')
    resetConversation(rv)
    expect(readFileSync(join(run(), 'session.json.previous'), 'utf8')).toBe('new pin')
    expect(conversationState(run())).toBe('new-on-next-message')
    expect(readdirSync(run()).sort()).toEqual(['session.json', 'session.json.previous'])
  })
})

describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('a /new request is never lost', () => {
  const rv = `test-lost-${process.pid}`
  const run = () => runDirFor(rv)
  const newFile = () => join(run(), 'new')
  let dir: string
  let pid: number | null
  let sent: string[]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-lost-'))
    pid = null; sent = []
    mkdirSync(run(), { recursive: true })
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
  })
  afterEach(() => {
    quitAndKill(`claude-${rv}`, pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(run(), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  const savePin = () => {
    writeFileSync(join(run(), 't.jsonl'), '{}\n')
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: join(run(), 't.jsonl') }))
  }
  const done = renderMessage('new_done', { label: 'Lost' })

  test('is honoured at launch: reset first, then a fresh launch, and the file is gone', async () => {
    savePin()
    writeFileSync(newFile(), '')
    const launched = await spawnSession(rv, { token: 't', label: 'Lost', project: join(dir, 'project') })
    pid = launched?.pid ?? null
    expect(launched?.resume).toBe('fresh')
    const args = await recordedArgs(dir)
    expect(args).not.toContain('--resume')
    expect(args).not.toContain('--continue')
    expect(existsSync(newFile())).toBe(false)
    expect(existsSync(join(run(), 'session.json.previous'))).toBe(true)
  }, 20000)

  test('is honoured when the daemon finds the bot idle, and the owner is told', async () => {
    savePin()
    writeFileSync(newFile(), '')
    const state = newBotState({ token: 't', label: 'Lost' })
    const io: any = { listScreenIds: () => [], captureScreen: async () => '', connect: async () => {}, isRegistered: () => true,
      notify: async (m: string) => { sent.push(m) } }
    await monitorTick(rv, state, io)
    expect(conversationState(run())).toBe('new-on-next-message')
    expect(existsSync(newFile())).toBe(false)
    expect(sent).toEqual([done])
  })

  test('is honoured when the daemon connects at start-up, and the owner is told', async () => {
    savePin()
    writeFileSync(newFile(), '')
    const state = newBotState({ token: 't', label: 'Lost' })
    const client = { login: async () => {}, destroy: () => {} } as any
    await connectBot(rv, state, { createClient: () => client, isRegistered: () => true, notify: async m => { sent.push(m) } })
    expect(conversationState(run())).toBe('new-on-next-message')
    expect(existsSync(newFile())).toBe(false)
    expect(sent).toEqual([done])
  })

  test('is answered with new_failed when it cannot be honoured, and not asked again', async () => {
    savePin()
    mkdirSync(join(run(), 'session.json.previous', 'keep'), { recursive: true })
    writeFileSync(newFile(), '')
    const state = newBotState({ token: 't', label: 'Lost' })
    const io: any = { listScreenIds: () => [], captureScreen: async () => '', connect: async () => {}, isRegistered: () => true,
      notify: async (m: string) => { sent.push(m) } }
    await monitorTick(rv, state, io)
    await monitorTick(rv, state, io)
    expect(sent).toEqual([renderMessage('new_failed', { label: 'Lost' })])
    expect(conversationState(run())).toBe('pinned')
  })

  test('a sleep request is still left to the session that asked', async () => {
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, '{}\n')
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    writeFileSync(join(run(), 'sleep'), '')
    const launched = await spawnSession(rv, { token: 't', label: 'Lost', project: join(dir, 'project') })
    pid = launched?.pid ?? null
    expect(existsSync(join(run(), 'sleep'))).toBe(false)
    expect(launched?.resume).toBe('pinned')
  }, 20000)
})

describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('a /project request is never lost', () => {
  const rv = `test-lostp-${process.pid}`
  const run = () => runDirFor(rv)
  let dir: string
  let pid: number | null
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-lostp-')))
    pid = null
    mkdirSync(join(dir, 'work'))
    mkdirSync(join(run(), 'switch'), { recursive: true })
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
  })
  afterEach(() => {
    quitAndKill(`claude-${rv}`, pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(run(), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  const config = () => ({ token: 't', label: 'Lost', project: join(dir, 'default'), projects: { work: join(dir, 'work') } })

  test('is honoured at launch: switch first, then the launch is in the new project, fresh, and the directory is empty', async () => {
    writeFileSync(join(run(), 'switch', 'work'), '')
    const launched = await spawnSession(rv, config())
    pid = launched?.pid ?? null
    expect(launched?.resume).toBe('fresh')
    const args = await recordedArgs(dir)
    expect(args).not.toContain('--continue')
    expect(readFileSync(join(dir, 'done'), 'utf8').trim()).toBe(join(dir, 'work'))
    expect(readdirSync(join(run(), 'switch'))).toEqual([])
    expect(readFileSync(join(run(), 'project'), 'utf8').trim()).toBe('work')
  }, 20000)

  test('with a switch and a new request, the reset applies to the project switched to', async () => {
    writeFileSync(join(run(), 'switch', 'work'), '')
    writeFileSync(join(run(), 'new'), '')
    const launched = await spawnSession(rv, config())
    pid = launched?.pid ?? null
    expect(launched?.resume).toBe('fresh')
    expect(existsSync(join(run(), 'new'))).toBe(false)
    expect(readFileSync(join(dir, 'done'), 'utf8').trim()).toBe(join(dir, 'work'))
  }, 20000)

  test('a switch that cannot be done still launches in the project the bot is in, and the request is spent', async () => {
    rmSync(join(dir, 'work'), { recursive: true })
    writeFileSync(join(run(), 'switch', 'work'), '')
    const launched = await spawnSession(rv, config())
    pid = launched?.pid ?? null
    expect(launched).not.toBeNull()
    expect(readFileSync(join(dir, 'done'), 'utf8').trim()).toBe(join(dir, 'default'))
    expect(readdirSync(join(run(), 'switch'))).toEqual([])
  }, 20000)
})
