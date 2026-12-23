// status.json and doctor --status.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  type ConversationState,
  buildStatus,
  createStatusPublisher,
  markLaunched,
  newBotState,
  idleActivityFor,
  resetConversation,
  runDirFor,
} from './sentinel.ts'
import { UUID, hasJq, mode } from './test-helpers.ts'

// ── status.json ───────────────────────────────────────────────────────────────
describe('buildStatus', () => {
  const token = 'secret-token-value'
  const startedAt = Date.parse('2026-12-01T10:00:00.000Z')
  const build = (bots: Array<[string, ReturnType<typeof newBotState>]>, now = startedAt + 1000) =>
    buildStatus({ version: '2.0.0', pid: 123, startedAt, now, bots: new Map(bots), defaultProject: '/home/u/Documents' })

  test('describes an idle bot, with nulls for what is not set', () => {
    expect(build([['agent-1', newBotState({ token, label: 'Agent 1' })]])).toEqual({
      version: '2.0.0', pid: 123, started_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:01.000Z',
      bots: {
        'agent-1': {
          label: 'Agent 1', status: 'idle', project: '/home/u/Documents',
          model: null, effort: null, permission_mode: 'bypass', session: null,
          plugins: null, new_conversation_after_hours: null, conversation: 'none',
          projects: null, current_project: 'default', session_messages: 'default', notes: { pending: 0, next_due: null },
        },
      },
    })
  })

  test('says which plugins a bot keeps, its age limit and where its conversation stands', () => {
    const entry = (config: object, conversation?: ConversationState) => buildStatus({
      version: '2.1.0', pid: 1, startedAt, now: startedAt, defaultProject: '/p',
      bots: new Map([['a', newBotState({ token, label: 'A', ...config })]]),
      conversationOf: conversation && (() => conversation),
    }).bots.a
    expect(entry({ plugins: [] })).toMatchObject({ plugins: [], new_conversation_after_hours: null })
    expect(entry({ plugins: ['remember', 'tools@m'], new_conversation_after_hours: 12 }))
      .toMatchObject({ plugins: ['remember', 'tools@m'], new_conversation_after_hours: 12 })
    expect(entry({ plugins: 'remember', new_conversation_after_hours: '6' })).toMatchObject({ plugins: null, new_conversation_after_hours: null })
    expect(entry({ plugins: ['a', 7] }).plugins).toBeNull()
    for (const nonsense of [0, -1, -0, 'soon', null, NaN, Infinity, Number.MAX_VALUE]) {
      expect(entry({ new_conversation_after_hours: nonsense }).new_conversation_after_hours).toBeNull()
    }
    for (const conversation of ['pinned', 'new-on-next-message', 'none'] as const) {
      expect(entry({}, conversation).conversation).toBe(conversation)
    }
  })

  test('judges the conversation by the bot\'s own folder and limit', () => {
    const name = `test-status2-${process.pid}`
    const root = mkdtempSync(join(tmpdir(), 'sentinel-status2-'))
    const transcript = join(root, 't.jsonl')
    writeFileSync(transcript, '{}\n')
    mkdirSync(runDirFor(name), { recursive: true })
    writeFileSync(join(runDirFor(name), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript, cwd: join(root, 'a') }))
    mkdirSync(join(root, 'a'))
    const status = (config: object) => buildStatus({
      version: '2.1.0', pid: 1, startedAt, now: startedAt, defaultProject: join(root, 'default'),
      bots: new Map([[name, newBotState({ token, label: 'A', ...config })]]),
    }).bots[name].conversation
    try {
      expect(status({ project: join(root, 'a') })).toBe('pinned')
      expect(status({ project: join(root, 'b') })).toBe('new-on-next-message')
      expect(status({})).toBe('new-on-next-message')  // the default folder is not where it ran
      const old = new Date(Date.now() - 5 * 3_600_000)
      utimesSync(transcript, old, old)
      expect(status({ project: join(root, 'a'), new_conversation_after_hours: 1 })).toBe('new-on-next-message')
    } finally {
      rmSync(runDirFor(name), { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('reads the conversation from the bot\'s run directory unless told otherwise', () => {
    const name = `test-status-${process.pid}`
    const status = () => buildStatus({
      version: '2.1.0', pid: 1, startedAt, now: startedAt, defaultProject: '/p',
      bots: new Map([[name, newBotState({ token, label: 'A' })]]),
    }).bots[name].conversation
    try {
      expect(status()).toBe('none')
      resetConversation(name)
      expect(status()).toBe('new-on-next-message')
    } finally {
      rmSync(runDirFor(name), { recursive: true, force: true })
    }
  })

  describe('projects', () => {
    const name = `test-statusproj-${process.pid}`
    const run = () => runDirFor(name)
    let root: string
    beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-statusproj-'))); mkdirSync(join(root, 'work')); mkdirSync(run(), { recursive: true }) })
    afterEach(() => { rmSync(run(), { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }) })
    const entry = (config: object) => build([[name, newBotState({ token, label: 'P', project: join(root, 'default'), ...config })]]).bots[name]

    test('says which projects a bot has, and which it is in, with the folder of the current one', () => {
      const projects = { work: join(root, 'work'), play: join(root, 'play') }
      expect(entry({ projects })).toMatchObject({ projects, current_project: 'default', project: join(root, 'default') })
      writeFileSync(join(run(), 'project'), 'work\n')
      expect(entry({ projects })).toMatchObject({ projects, current_project: 'work', project: join(root, 'work') })
    })

    test('lists only the valid entries, and null when there are none', () => {
      expect(entry({ projects: { work: join(root, 'work'), Bad: '/x', rel: 'a/b', default: '/y' } }).projects).toEqual({ work: join(root, 'work') })
      for (const none of [undefined, {}, [], 'work', { Bad: '/x' }]) expect(entry({ projects: none }).projects).toBeNull()
    })

    test('names the default project when the current one is no longer configured', () => {
      writeFileSync(join(run(), 'project'), 'gone\n')
      expect(entry({ projects: { work: join(root, 'work') } })).toMatchObject({ current_project: 'default', project: join(root, 'default') })
    })

    test('judges the conversation by the current project: its folder, and never --continue for a named one', () => {
      const transcript = join(root, 't.jsonl')
      writeFileSync(transcript, '{}\n')
      const pin = (cwd?: string) => writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript, ...(cwd ? { cwd } : {}) }))
      writeFileSync(join(run(), 'project'), 'work\n')
      const projects = { work: join(root, 'work') }
      pin(join(root, 'work'))
      expect(entry({ projects }).conversation).toBe('pinned')
      pin(join(root, 'default'))  // made in another project's folder
      expect(entry({ projects }).conversation).toBe('new-on-next-message')
      pin()  // a pin that does not say where it ran is not a named project's
      expect(entry({ projects }).conversation).toBe('new-on-next-message')
    })
  })

  test('shows the current project in the idle presence: the folder name for the default one, the name for a named one', () => {
    const name = `test-presence-${process.pid}`
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-presence-')))
    mkdirSync(runDirFor(name), { recursive: true })
    const config = { token, label: 'P', project: join(root, 'my-app'), projects: { work: join(root, 'work') } }
    try {
      expect(idleActivityFor(name, config)).toBe('Idle — my-app — DM to start')
      writeFileSync(join(runDirFor(name), 'project'), 'work\n')
      expect(idleActivityFor(name, config)).toBe('Idle — work — DM to start')
    } finally {
      rmSync(runDirFor(name), { recursive: true, force: true }); rmSync(root, { recursive: true, force: true })
    }
  })

  test('describes the session of an active bot', () => {
    const state = newBotState({ token, label: 'A', project: '/p', model: 'opus', effort: 'high', permission_mode: 'atuo' })
    markLaunched(state, startedAt, 'fresh', { chatId: '1', messageId: '2', author: 'o', content: 'wake-secret', attachmentCount: 0 })
    Object.assign(state, { sessionPid: 456, sessionId: UUID, readyAt: startedAt + 500 })
    const status = build([['a', state]])
    expect(status.bots.a).toEqual({
      label: 'A', status: 'active', project: '/p', model: 'opus', effort: 'high', permission_mode: 'manual',
      session: { pid: 456, started_at: '2026-12-01T10:00:00.000Z', session_id: UUID, ready: true },
      plugins: null, new_conversation_after_hours: null, conversation: 'none',
      projects: null, current_project: 'default', session_messages: 'default', notes: { pending: 0, next_due: null },
    })
    expect(JSON.stringify(status)).not.toContain(token)
    expect(JSON.stringify(status)).not.toContain('wake-secret')
  })

  test('reports an unknown id and readiness, and no session without a PID or when not active', () => {
    const state = newBotState({ token, label: 'A' })
    markLaunched(state, startedAt, 'fresh')
    expect(build([['a', state]]).bots.a.session).toBeNull()
    state.sessionPid = 456
    expect(build([['a', state]]).bots.a.session).toMatchObject({ session_id: null, ready: false })
    state.status = 'spawning'
    expect(build([['a', state]]).bots.a.session).toBeNull()
  })
})

describe('createStatusPublisher', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-status-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('writes privately and atomically, on a change and otherwise every 30 seconds', () => {
    const file = join(dir, 'status.json')
    let now = 1_000_000
    const state = newBotState({ token: 't', label: 'A' })
    const publish = createStatusPublisher(file,
      at => buildStatus({ version: '1', pid: 1, startedAt: 0, now: at, bots: new Map([['a', state]]), defaultProject: '/p' }),
      () => now)
    const written = () => JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, 'old', { mode: 0o644 })
    publish()
    expect(mode(file)).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['status.json'])
    const first = written().updated_at
    now += 29_999
    publish()
    expect(written().updated_at).toBe(first)
    now += 1
    publish()
    expect(written().updated_at).not.toBe(first)
    now += 1
    state.status = 'errored'
    publish()
    expect(written().bots.a.status).toBe('errored')
  })

  test('does not throw when the file cannot be written, and tries again', () => {
    const file = join(dir, 'missing', 'status.json')
    const publish = createStatusPublisher(file, at => buildStatus({ version: '1', pid: 1, startedAt: 0, now: at, bots: new Map(), defaultProject: '/p' }))
    publish()
    mkdirSync(join(dir, 'missing'))
    publish()
    expect(existsSync(file)).toBe(true)
  })
})

// The command-line reader of status.json.
describe.skipIf(!hasJq)('doctor --status', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-doctor-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('reads the state the daemon publishes, without the token', () => {
    const token = 'secret-token-value'
    const sentinelDir = join(dir, 'sentinel')
    mkdirSync(sentinelDir)
    writeFileSync(join(sentinelDir, 'bots.json'),
      JSON.stringify({ _config: { owner_id: '42' }, 'test-status': { token, label: 'Test Status' } }))
    const state = newBotState({ token, label: 'Test Status' })
    markLaunched(state, Date.now(), 'fresh')
    state.sessionPid = 456
    createStatusPublisher(join(sentinelDir, 'status.json'), now => buildStatus({
      version: '2.0.0', pid: 123, startedAt: now, now, bots: new Map([['test-status', state]]), defaultProject: '/p',
    }))()

    const r = spawnSync('bash', [join(import.meta.dir, '..', 'scripts', 'doctor.sh'), '--status'], {
      env: { PATH: process.env.PATH!, HOME: join(dir, 'home'), SENTINEL_DIR: sentinelDir, SENTINEL_SKIP_SERVICE: '1' },
    })
    expect(r.status).toBe(0)
    const out = r.stdout.toString()
    const report = JSON.parse(out)
    expect(report.source).toBe('daemon')
    expect(report.daemon).toMatchObject({ version: '2.0.0', pid: 123 })
    expect(report.bots['test-status']).toMatchObject({ status: 'active', session: { pid: 456, ready: false } })
    expect(out + r.stderr.toString()).not.toContain(token)
  })
})
