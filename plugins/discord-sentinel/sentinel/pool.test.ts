// The bot pool: connecting, locks, reloading the registry and shutting down.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  applyRegistry,
  connectAndMonitor,
  connectBot,
  handleWake,
  newBotState,
  readWhenComplete,
  runDirFor,
  spawnSession,
  startLockMonitor,
  wakingBot,
} from './sentinel.ts'
import { hasScreen, mode, recordedArgs, recordAndStay, quitAndKill } from './test-helpers.ts'

// ── Safe restarts ─────────────────────────────────────────────────────────────
describe('wakingBot', () => {
  const wake = { chatId: '1', messageId: '2', author: 'o', content: 'c', attachmentCount: 0 }

  test('names a bot that is spawning or has an unanswered DM', () => {
    const idle = newBotState({ token: 't', label: 'a' })
    const named = (state: object) => wakingBot(new Map([['quiet', idle], ['busy', { ...idle, ...state }]]))
    expect(wakingBot(new Map())).toBeUndefined()
    expect(named({})).toBeUndefined()
    expect(named({ status: 'active' })).toBeUndefined()
    expect(named({ status: 'spawning' })).toBe('busy')
    expect(named({ status: 'active', pendingWake: wake })).toBe('busy')
  })
})

// ── The owner across restarts, and shutdown ───────────────────────────────────
// Child processes with HOME in a temp directory: channels live under ~/.claude.
describe('provisionChannels', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-owner-'))
    mkdirSync(join(dir, 'sentinel'))
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  // Each call is a separate process, as across a daemon restart.
  const provision = (owner: string | null, names = ['test-a']) => {
    const bots = Object.fromEntries(names.map(name => [name, { token: 't', label: name }]))
    const r = spawnSync(process.execPath, ['-e', `
      const m = await import(${JSON.stringify(join(import.meta.dir, 'sentinel.ts'))})
      m.provisionChannels(${JSON.stringify(bots)}, ${JSON.stringify(owner)})
      process.exit(0)
    `], { cwd: join(import.meta.dir, '..'), env: { PATH: process.env.PATH!, HOME: join(dir, 'home'), SENTINEL_DIR: join(dir, 'sentinel') } })
    expect(r.status).toBe(0)
  }
  const accessFile = () => join(dir, 'home', '.claude', 'channels', 'discord-test-a', 'access.json')
  const allowed = () => JSON.parse(readFileSync(accessFile(), 'utf8')).allowFrom
  const record = () => join(dir, 'sentinel', '.owner')

  test('replaces an owner changed while the daemon was down, and removes a cleared one', () => {
    provision('41')
    expect(allowed()).toEqual(['41'])
    expect(readFileSync(record(), 'utf8')).toBe('41\n')
    expect(mode(record())).toBe(0o600)
    const access = JSON.parse(readFileSync(accessFile(), 'utf8'))
    writeFileSync(accessFile(), JSON.stringify({ ...access, allowFrom: ['7', '41'] }))
    provision('42')
    expect(allowed()).toEqual(['7', '42'])
    provision('')
    expect(allowed()).toEqual(['7'])
    expect(readFileSync(record(), 'utf8')).toBe('\n')
  })

  test('leaves allowlists and the record alone while the owner is unreadable', () => {
    provision(null)
    expect(existsSync(accessFile())).toBe(false)
    expect(existsSync(record())).toBe(false)
    provision('41')
    const before = readFileSync(accessFile(), 'utf8')
    provision(null)
    expect(readFileSync(accessFile(), 'utf8')).toBe(before)
    expect(readFileSync(record(), 'utf8')).toBe('41\n')
  })

  // A missing or emptied bots.json must not forget who was allowed.
  test('keeps the record while there is no bot to apply it to', () => {
    provision('41')
    provision('', [])
    expect(readFileSync(record(), 'utf8')).toBe('41\n')
    provision('42')
    expect(allowed()).toEqual(['42'])
  })
})

describe('graceful shutdown', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-shutdown-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  // A daemon with no bots and no sync talks to nobody.
  test('says that an unquoted owner_id must be a string', async () => {
    const sentinelDir = join(dir, 'sentinel')
    mkdirSync(sentinelDir)
    writeFileSync(join(sentinelDir, 'bots.json'), '{"_config":{"owner_id":123456789012345678}}')
    const status = join(sentinelDir, 'status.json')
    const daemon = Bun.spawn([process.execPath, join(import.meta.dir, 'sentinel.ts')], {
      cwd: join(import.meta.dir, '..'),
      env: { PATH: process.env.PATH!, HOME: join(dir, 'home'), SENTINEL_DIR: sentinelDir, SENTINEL_DISABLE_AUTOSYNC: '1' },
      stdout: 'ignore', stderr: 'ignore',
    })
    try {
      for (let i = 0; i < 100 && !existsSync(status); i++) await new Promise(r => setTimeout(r, 100))
      const logs = join(sentinelDir, 'logs')
      const text = readdirSync(logs).map(f => readFileSync(join(logs, f), 'utf8')).join('')
      expect(text).toContain('owner_id must be a quoted string')
    } finally {
      daemon.kill('SIGKILL')
      await daemon.exited
    }
  }, 30000)

  test('deletes status.json', async () => {
    const status = join(dir, 'sentinel', 'status.json')
    const daemon = Bun.spawn([process.execPath, join(import.meta.dir, 'sentinel.ts')], {
      cwd: join(import.meta.dir, '..'),
      env: { PATH: process.env.PATH!, HOME: join(dir, 'home'), SENTINEL_DIR: join(dir, 'sentinel'), SENTINEL_DISABLE_AUTOSYNC: '1' },
      stdout: 'ignore', stderr: 'ignore',
    })
    try {
      for (let i = 0; i < 100 && !existsSync(status); i++) await new Promise(r => setTimeout(r, 100))
      expect(existsSync(status)).toBe(true)
      daemon.kill('SIGTERM')
      expect(await daemon.exited).toBe(0)
      expect(existsSync(status)).toBe(false)
    } finally {
      daemon.kill('SIGKILL')
    }
  }, 30000)
})

// ── Removal during a login (the Discord client is stubbed) ────────────────────
describe.skipIf(!process.env.SENTINEL_DIR)('connectBot for a bot removed during the login', () => {
  const name = `test-login-${process.pid}`
  let registered: boolean
  let destroyed: number
  const deps = (login: () => Promise<void>) => ({
    createClient: () => ({ login, destroy: () => { destroyed++ } }) as any,
    isRegistered: () => registered,
  })
  beforeEach(() => { registered = true; destroyed = 0 })
  const removedThen = (outcome: () => void) => async () => { registered = false; outcome() }
  const refused = () => { throw new Error('login refused') }

  test('arms a retry for a registered bot whose login fails', async () => {
    const state = newBotState({ token: 't', label: 'a' })
    await connectBot(name, state, deps(async () => refused()))
    expect(state.status).toBe('errored')
    expect(state.retryTimer).not.toBeNull()
    clearTimeout(state.retryTimer!)
  })

  test('arms none once the bot is gone', async () => {
    const state = newBotState({ token: 't', label: 'a' })
    await connectBot(name, state, deps(removedThen(refused)))
    expect(state.retryTimer).toBeNull()
    expect(state.client).toBeNull()
  })

  test('closes a client whose login succeeds after the bot is gone', async () => {
    const state = newBotState({ token: 't', label: 'a' })
    await connectBot(name, state, deps(removedThen(() => {})))
    expect(destroyed).toBe(1)
    expect(state.client).toBeNull()
  })

  test('starts a monitor only for a bot still registered after the connect', async () => {
    let monitors = 0
    const state = newBotState({ token: 't', label: 'a' })
    const io = { connect: async () => {}, isRegistered: () => registered, monitor: () => { monitors++ } }
    await connectAndMonitor(name, state, io)
    expect(monitors).toBe(1)
    await connectAndMonitor(name, state, { ...io, connect: async () => { registered = false } })
    expect(monitors).toBe(1)
  })
})

describe('readWhenComplete', () => {
  let dir: string
  let file: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-read-')); file = join(dir, 'f') })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('returns a file once it has stopped growing', async () => {
    writeFileSync(file, '')
    setTimeout(() => writeFileSync(file, 'done'), 50)
    expect(await readWhenComplete(file, 1000)).toBe('done')
  })

  test('is null for a file that stays empty', async () => {
    writeFileSync(file, '')
    expect(await readWhenComplete(file, 100)).toBeNull()
  })

  test('is null for a file still growing when the wait runs out', async () => {
    writeFileSync(file, 'x')
    const writer = setInterval(() => appendFileSync(file, 'x'), 5)
    try {
      expect(await readWhenComplete(file, 200)).toBeNull()
    } finally {
      clearInterval(writer)
    }
  })
})


describe.skipIf(!process.env.SENTINEL_DIR)('startLockMonitor', () => {
  // Two registry reloads during one login would otherwise leave a timer nobody clears.
  test('replaces the monitor a bot already has', () => {
    const state = newBotState({ token: 't', label: 'a' })
    const cleared = spyOn(globalThis, 'clearInterval')
    try {
      startLockMonitor('test-monitor', state)
      const first = state.lockCheckTimer
      startLockMonitor('test-monitor', state)
      expect(state.lockCheckTimer).not.toBe(first)
      expect(cleared.mock.calls.map(([timer]) => timer)).toContain(first)
    } finally {
      cleared.mockRestore()
      clearInterval(state.lockCheckTimer!)
    }
  })
})

// ── A registry reload reaches the next launch ─────────────────────────────────
// Confirmed on a real machine with 1.x: the log said "bots.json changed —
// reloading" and the next session still used the old model.
describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('a registry reload', () => {
  const name = `test-reload-${process.pid}`
  let dir: string
  let pid: number | null
  const none = async () => {}
  const reloadIo = { stopMonitor: () => {}, disconnect: none, connectAndMonitor: none }
  const data = { channel_id: '1', id: '2', author: { id: '42', username: 'owner' }, content: 'hello', attachments: [] }
  const wakeIo = (bots: Map<string, any>) => ({
    isRegistered: (n: string, state: any) => bots.get(n) === state,
    reply: none, disconnect: none, spawn: spawnSession, connect: none, notify: none,
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-reload-'))
    pid = null
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
  })
  afterEach(() => {
    quitAndKill(`claude-${name}`, pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(runDirFor(name), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  test('changes model, effort and plugins of a bot that keeps its token, for its next launch', async () => {
    const before = { token: 't', label: 'Reload', project: join(dir, 'project'), model: 'opus', effort: 'low', plugins: ['a'] }
    const after = { ...before, model: 'sonnet', effort: 'high', plugins: ['remember'] }
    const state = newBotState(before)
    const bots = new Map([[name, state]])

    await applyRegistry({ [name]: after }, bots, reloadIo)
    expect(bots.get(name)).toBe(state)  // the same state: no reconnect
    expect(state.config).toEqual(after)

    const installed = join(dir, 'installed_plugins.json')
    writeFileSync(installed, JSON.stringify({ plugins: { 'discord@claude-plugins-official': [], 'a@m': [], 'remember@m': [] } }))
    await handleWake(name, state, data, {
      ...wakeIo(bots), spawn: (n, c, w) => spawnSession(n, c, w, { installedPluginsPath: installed }),
    })
    pid = state.sessionPid ?? null
    const args = await recordedArgs(dir)
    expect(JSON.parse(readFileSync(join(runDirFor(name), 'settings.json'), 'utf8')).enabledPlugins).toEqual({ 'a@m': false })
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4)).toEqual(['--model', 'sonnet', '--effort', 'high'])
    expect(args).not.toContain('opus')
  }, 20000)

  test('connects a new bot, drops a removed one, and reconnects when the token changes', async () => {
    const calls: string[] = []
    const io = {
      stopMonitor: (state: any) => calls.push(`stop ${state.config.label}`),
      disconnect: async (n: string) => { calls.push(`disconnect ${n}`) },
      connectAndMonitor: async (n: string) => { calls.push(`connect ${n}`) },
    }
    const kept = newBotState({ token: 't1', label: 'Kept' })
    const gone = newBotState({ token: 't2', label: 'Gone' })
    const bots = new Map([['kept', kept], ['gone', gone]])
    await applyRegistry({ kept: { token: 't3', label: 'Kept' }, fresh: { token: 't4', label: 'Fresh' } }, bots, io)
    expect([...bots.keys()].sort()).toEqual(['fresh', 'kept'])
    expect(bots.get('kept')).toBe(kept)
    expect(kept.config.token).toBe('t3')
    expect(calls).toEqual(['stop Gone', 'disconnect gone', 'stop Kept', 'disconnect kept', 'connect kept', 'connect fresh'])
  })
})

describe.skipIf(!process.env.SENTINEL_DIR)('a reload and the current project', () => {
  const name = `test-reload-${process.pid}`
  const run = () => runDirFor(name)
  const io = { stopMonitor: () => {}, disconnect: async () => {}, connectAndMonitor: async () => {} }
  beforeEach(() => { rmSync(run(), { recursive: true, force: true }); mkdirSync(run(), { recursive: true }); writeFileSync(join(run(), 'project'), 'removed\n') })
  afterEach(() => rmSync(run(), { recursive: true, force: true }))

  test('moves an idle bot whose current project was removed from the configuration back to default', async () => {
    const before = { token: 't', label: 'R', project: '/p', projects: { removed: '/q' } }
    const state = newBotState(before)
    state.status = 'idle'
    const running = new Map([[name, state]])
    await applyRegistry({ [name]: { token: 't', label: 'R', project: '/p' } }, running, io)
    expect(readFileSync(join(run(), 'project'), 'utf8').trim()).toBe('default')
  })

  test('leaves a bot with a live or starting session alone: its files belong to that session', async () => {
    for (const status of ['active', 'spawning'] as const) {
      writeFileSync(join(run(), 'project'), 'removed\n')
      const state = newBotState({ token: 't', label: 'R', project: '/p', projects: { removed: '/q' } })
      state.status = status
      await applyRegistry({ [name]: { token: 't', label: 'R', project: '/p' } }, new Map([[name, state]]), io)
      expect(readFileSync(join(run(), 'project'), 'utf8').trim()).toBe('removed')
    }
  })
})
