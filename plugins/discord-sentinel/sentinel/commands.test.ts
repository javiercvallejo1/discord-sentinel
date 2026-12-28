// Owner commands: /model, /effort and the others.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  appendFileSync,
  symlinkSync,
  copyFileSync,
  existsSync,
  lstatSync,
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
  applyRegistry,
  conversationState,
  handleWake,
  monitorTick,
  newBotState,
  parseIdleCommand,
  IDLE_COMMANDS,
  parseSettingValue,
  sendReply,
  saveBotSetting,
  transcriptFacts,
  parseRegistry,
  renderMessage,
  runDirFor,
  TRANSCRIPT_TAIL_WINDOWS,
  wakingBot,
} from './sentinel.ts'
import {
  noteOf,
  putNote,
  asSessionHook,
  hasJq,
  logsSince,
  t0,
  minute,
  tick,
  pinConversation,
} from './test-helpers.ts'

const helpText = (label: string, projects: boolean) => [
  `**${label}** takes these commands:`,
  '`/status` what the bot is doing, its model, context and pending notes',
  '`/model` show or change the model, e.g. /model sonnet',
  '`/effort` show or change the effort, e.g. /effort high',
  '`/new` start a new conversation',
  '`/continue` pick up the most recent other conversation in this folder',
  '`/compact` shorten the conversation by summarizing it',
  '`/goal` work until a goal is met: /goal <text>; /goal shows it, /goal clear ends it',
  ...(projects ? ['`/project` list the projects, or switch with /project <name>'] : []),
  '`/sessions` list your own open sessions on this computer; /sessions on tells you when one waits for you',
  '`/take` carry on with one of them here: /take <number>',
  "`/back` return to the bot's own conversation",
  '`/notes` list pending notes; /notes clear cancels them',
  '`/usage` tokens each bot used today and this week',
  '`/update` install the newest version of the sentinel',
  '`/sleep` end the session',
  '`/help` this list',
  'Anything else you send is a normal message to the bot.',
].join('\n')

/** bots.json of the test directory, with one bot. */
const registryFile = () => join(process.env.SENTINEL_DIR!, 'bots.json')
const writeRegistry = (name: string, entry: object) =>
  writeFileSync(registryFile(), JSON.stringify({ _config: { owner_id: '100000000000000001' }, [name]: entry }))
const savedEntry = (name: string) => JSON.parse(readFileSync(registryFile(), 'utf8'))[name]

describe('parseIdleCommand', () => {
  test('reads /new and /sleep, in any case, with or without text after them', () => {
    expect(parseIdleCommand('/new')).toEqual({ name: 'new', rest: '' })
    expect(parseIdleCommand(' /Continue  go on ')).toEqual({ name: 'continue', rest: 'go on' })
    expect(parseIdleCommand('/continued')).toBeNull()
    expect(parseIdleCommand('  /NEW \n')).toEqual({ name: 'new', rest: '' })
    expect(parseIdleCommand('/new  what is up\nsecond line ')).toEqual({ name: 'new', rest: 'what is up\nsecond line' })
    expect(parseIdleCommand('/new\nhello')).toEqual({ name: 'new', rest: 'hello' })
    expect(parseIdleCommand('/Sleep')).toEqual({ name: 'sleep', rest: '' })
    expect(parseIdleCommand('/sleep now please')).toEqual({ name: 'sleep', rest: 'now please' })
  })

  test('reads /project and /projects the same way', () => {
    expect(parseIdleCommand('/project')).toEqual({ name: 'project', rest: '' })
    expect(parseIdleCommand(' /Projects ')).toEqual({ name: 'project', rest: '' })
    expect(parseIdleCommand('/project work')).toEqual({ name: 'project', rest: 'work' })
    expect(parseIdleCommand('/PROJECT work  fix the\nbuild ')).toEqual({ name: 'project', rest: 'work  fix the\nbuild' })
  })

  test('leaves everything else to wake the bot', () => {
    for (const text of ['', 'hello', 'please /new', '/newer', '/new-chat', '/projectx', '/project-x', '/', '//new', '/sleeping', 'new']) {
      expect(parseIdleCommand(text)).toBeNull()
    }
  })
})


describe('v24 setting values', () => {
  test('takes the model aliases and full ids, in any case, stored lower case', () => {
    for (const [given, value] of [['opus', 'opus'], [' Sonnet ', 'sonnet'], ['FABLE[1M]', 'fable[1m]'], ['haiku', 'haiku'],
      ['opusplan', 'opusplan'], ['claude-fable-5', 'claude-fable-5'], ['Claude-Opus-4.1[1m]', 'claude-opus-4.1[1m]']]) {
      expect(parseSettingValue('model', given)).toEqual({ value })
    }
    for (const bad of ['', 'opusplan[1m]', 'gpt', 'claude-', `claude-${'a'.repeat(61)}`, 'opus please', 'claude-a b', "claude-'x"]) {
      expect(parseSettingValue('model', bad)).toBeNull()
    }
  })

  test('takes the effort levels, and default removes either key', () => {
    for (const level of ['low', 'medium', 'High', 'xhigh', 'MAX']) expect(parseSettingValue('effort', level)).toEqual({ value: level.toLowerCase() })
    for (const bad of ['', 'highest', 'opus']) expect(parseSettingValue('effort', bad)).toBeNull()
    expect(parseSettingValue('model', 'Default')).toEqual({ value: null })
    expect(parseSettingValue('effort', 'default')).toEqual({ value: null })
  })
})

describe('v24 saveBotSetting', () => {
  let dir: string
  let file: string
  const registry = {
    _config: { owner_id: '100000000000000001' },
    'test-a': { token: 'tok-a', label: 'A', extra: { deep: [1, 2] } },
    'test-b': { token: 'tok-b', label: 'B', model: 'opus', effort: 'low' },
  }
  const text = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-save-'))
    file = join(dir, 'bots.json')
    writeFileSync(file, JSON.stringify(registry), { mode: 0o644 })
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('changes one key of one bot and keeps everything else, in order, owner-only', () => {
    expect(saveBotSetting('test-a', 'model', 'sonnet', file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(text({ ...registry, 'test-a': { ...registry['test-a'], model: 'sonnet' } }))
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(saveBotSetting('test-b', 'effort', null, file)).toBe(true)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved['test-b']).toEqual({ token: 'tok-b', label: 'B', model: 'opus' })
    expect(Object.keys(saved)).toEqual(['_config', 'test-a', 'test-b'])
    expect(readdirSync(dir)).toEqual(['bots.json'])
  })

  test('writes through a symlink and leaves the link', () => {
    const link = join(dir, 'link.json')
    symlinkSync(file, link)
    expect(saveBotSetting('test-a', 'effort', 'max', link)).toBe(true)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8'))['test-a'].effort).toBe('max')
  })

  test('refuses, and writes nothing, for anything it cannot keep whole', () => {
    for (const content of ['not json tok-a', '[]', '"x"', '{"test-a": "tok-a"}', '{"test-b": {"token": "t"}}',
      // An unquoted Discord id would come back as another number.
      '{"_config": {"owner_id": 100000000000000001}, "test-a": {"token": "t"}}']) {
      writeFileSync(file, content)
      expect(saveBotSetting('test-a', 'model', 'sonnet', file)).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(content)
    }
    writeFileSync(file, text(registry))
    for (const bot of ['_config', 'test-none', 'constructor']) expect(saveBotSetting(bot, 'model', 'sonnet', file)).toBe(false)
    expect(saveBotSetting('test-a', 'model', 'sonnet', join(dir, 'gone.json'))).toBe(false)
    expect(existsSync(join(dir, 'gone.json'))).toBe(false)
  })
})

describe('v24 transcriptFacts', () => {
  let dir: string
  let path: string
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()
  const reply = (tokens: number, extra: object = {}) => JSON.stringify({
    type: 'assistant', timestamp: at(1),
    message: { usage: { input_tokens: 2, cache_read_input_tokens: tokens - 12, cache_creation_input_tokens: 10, output_tokens: 999 } }, ...extra,
  })
  const boundary = (minute: number, pre: number, post: number) => JSON.stringify({
    type: 'system', subtype: 'compact_boundary', timestamp: at(minute), compactMetadata: { preTokens: pre, postTokens: post },
  })
  const write = (...lines: string[]) => writeFileSync(path, lines.join('\n') + '\n')
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-facts-')); path = join(dir, 't.jsonl') })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('takes the newest usage as the context size, past lines that do not parse', () => {
    write(reply(50_000), reply(182_000), 'not json', reply(9, { isSidechain: true }), '{"type":"assistant","message":{}}')
    expect(transcriptFacts(path)).toEqual({ context: 182_000 })
  })

  test('takes what a newer compaction left, not an older usage', () => {
    write(reply(182_000), boundary(2, 182_000, 18_000))
    expect(transcriptFacts(path)).toEqual({ context: 18_000, compaction: { at: Date.parse(at(2)), pre: 182_000, post: 18_000 } })
    write(boundary(1, 5000, 100), boundary(2, 182_000, 18_000), reply(30_000))
    expect(transcriptFacts(path)).toEqual({ context: 30_000, compaction: { at: Date.parse(at(2)), pre: 182_000, post: 18_000 } })
  })

  test('looks further back in growing windows, and no further than the last', () => {
    const filler = JSON.stringify({ type: 'progress', pad: 'x'.repeat(70_000) })
    write(reply(1000), boundary(1, 2000, 500), reply(700), filler)
    expect(transcriptFacts(path)).toEqual({ context: 700, compaction: { at: Date.parse(at(1)), pre: 2000, post: 500 } })
    write(reply(1000), JSON.stringify({ pad: 'x'.repeat(TRANSCRIPT_TAIL_WINDOWS.at(-1)!) }))
    expect(transcriptFacts(path)).toEqual({})
  })

  test('knows nothing about a file that is not there', () => {
    expect(transcriptFacts(join(dir, 'none.jsonl'))).toEqual({})
  })
})

describe('v24 decideTick for a saved setting', () => {
  const stopped = t0 + 5 * minute
  const saved = { settingsAt: stopped - minute, stoppedAt: stopped, transcriptMtime: stopped, now: stopped + 5000 }

  test('ends the session once the turn that carried the command is over', () => {
    expect(tick(saved)).toEqual({ kill: 'settings' })
    expect(tick({ ...saved, now: saved.now - 1 })).toEqual({})
    expect(tick({ ...saved, settingsAt: stopped })).toEqual({ kill: 'settings' })
    expect(tick({ ...saved, settingsAt: stopped + 1 })).toEqual({})
    expect(tick({ ...saved, settingsAt: undefined })).toEqual({})
    expect(tick({ ...saved, stoppedAt: undefined })).toEqual({})
    expect(tick({ ...saved, transcriptMtime: undefined })).toEqual({})
    expect(tick({ ...saved, transcriptMtime: stopped + 3001 })).toEqual({})
    expect(tick({ ...saved, transcriptMtime: stopped + 3000 })).toEqual({ kill: 'settings' })
  })

  test('comes right after a due note', () => {
    expect(tick({ ...saved, now: stopped + minute, noteDue: true })).toEqual({ kill: 'note' })
    expect(tick({ ...saved, noteDue: true })).toEqual({ kill: 'settings' })
    expect(tick({ ...saved, sleepRequested: true })).toEqual({ kill: 'sleep' })
    expect(tick({ ...saved, timeoutHours: 0.01, idleTimeoutMinutes: 0.01 })).toEqual({ kill: 'settings' })
  })
})

describe('v24 the commands as idle commands', () => {
  test('/model, /effort and /status are commands, and words that only begin like them are not', () => {
    expect(parseIdleCommand(' /Model  Opus ')).toEqual({ name: 'model', rest: 'Opus' })
    expect(parseIdleCommand('/effort')).toEqual({ name: 'effort', rest: '' })
    expect(parseIdleCommand('/STATUS now')).toEqual({ name: 'status', rest: 'now' })
    expect(parseIdleCommand('/modelx')).toBeNull()
    expect(parseIdleCommand(' /HELP me')).toEqual({ name: 'help', rest: 'me' })
    expect(parseIdleCommand('/helpme')).toBeNull()
  })
})

describe.skipIf(!process.env.SENTINEL_DIR)('v24 commands to a sleeping bot', () => {
  const name = `test-cmd-${process.pid}`
  let replies: string[]
  let other: number
  const io = {
    isRegistered: () => true,
    reply: async (_: unknown, text: string) => { replies.push(text) },
    disconnect: async () => { other++ },
    spawn: async () => { other++; return null },
    notify: async () => {},
    connect: async () => { other++ },
  }
  const say = (content: string) => ({ channel_id: '1', id: '2', author: { id: '42', username: 'owner' }, content, attachments: [] })
  const entry = { token: 't', label: 'C' }
  const msg = (key: string, vars: Record<string, string> = {}) => renderMessage(key, { label: 'C', ...vars })
  let state: ReturnType<typeof newBotState>
  const send = async (content: string) => { replies = []; await handleWake(name, state, say(content), io); return replies }
  beforeEach(() => {
    other = 0
    state = newBotState({ ...entry })
    writeRegistry(name, entry)
    rmSync(runDirFor(name), { recursive: true, force: true })
  })
  afterEach(() => {
    rmSync(registryFile(), { force: true })
    rmSync(runDirFor(name), { recursive: true, force: true })
  })

  test('/model and /effort save the value and start nothing, not even a cooldown', async () => {
    expect(await send('/model OPUS')).toEqual([msg('setting_saved', { changes: 'model `opus`' })])
    expect(await send('/effort max')).toEqual([msg('setting_saved', { changes: 'effort `max`' })])
    expect(savedEntry(name)).toEqual({ ...entry, model: 'opus', effort: 'max' })
    expect(state.config).toMatchObject({ model: 'opus', effort: 'max' })
    expect([other, state.status, state.lastWakeAt]).toEqual([0, 'idle', undefined])
    expect(await send('/model default')).toEqual([msg('setting_saved', { changes: "model Claude Code's default" })])
    expect(savedEntry(name)).toEqual({ ...entry, effort: 'max' })
    expect('model' in state.config).toBe(false)
  })

  test('are answered during a wake cooldown, and leave it as it was', async () => {
    state.lastWakeAt = Date.now()
    const since = state.lastWakeAt
    expect(await send('/effort low')).toEqual([msg('setting_saved', { changes: 'effort `low`' })])
    expect([state.lastWakeAt, state.cooldownAnswered]).toEqual([since, undefined])
  })

  test('say what is set, what is not a value, and that nothing changes', async () => {
    expect(await send('/model')).toEqual([msg('model_usage', { current: "Claude Code's default" })])
    expect(await send('/effort')).toEqual([msg('effort_usage', { current: "Claude Code's default" })])
    expect(await send('/model @everyone `x`')).toEqual([msg('model_invalid', { value: 'everyonex' })])
    expect(await send('/effort <@1>')).toEqual([msg('effort_invalid', { value: '1' })])
    expect(await send('/model default')).toEqual([msg('setting_same', { setting: "model Claude Code's default" })])
    state.config = { ...state.config, effort: 'High' }
    expect(await send('/effort high')).toEqual([msg('setting_same', { setting: 'effort `high`' })])
    expect(savedEntry(name)).toEqual(entry)
  })

  test('say that nothing changed when bots.json cannot be written', async () => {
    writeFileSync(registryFile(), 'broken')
    expect(await send('/model opus')).toEqual([msg('setting_failed')])
    expect(state.config.model).toBeUndefined()
  })

  test('/help lists every command without waking the bot, /project only with projects', async () => {
    state.lastWakeAt = Date.now()
    const [plain] = await send('/help')
    expect(plain).toBe(helpText('C', false))
    expect(await send('/Help please')).toEqual([plain])
    state.config = { ...state.config, projects: { work: '/tmp/test-work' } }
    const [full] = await send('/help')
    expect(full).toBe(helpText('C', true))
    for (const command of Object.keys(IDLE_COMMANDS).filter(c => c !== '/projects')) {
      expect(full.split('\n').filter(line => line.startsWith(`\`${command}\` `))).toHaveLength(1)
    }
    expect(full.length).toBeLessThan(1500)
    expect([other, state.status, state.cooldownAnswered]).toEqual([0, 'idle', undefined])
  })

  test('/status of a sleeping bot: what is known, and no more', async () => {
    expect(await send('/status')).toEqual(["**C**\nAsleep\nModel: Claude Code's default · effort: Claude Code's default"])
    pinConversation(name)
    putNote(runDirFor(name), noteOf(1, { due: 1000 }))
    state.config = { ...state.config, model: 'opus', effort: 'low', projects: { work: '/tmp/test-work' } }
    expect(await send('/status')).toEqual([[
      '**C**', 'Asleep', 'Project: default', 'Model: opus · effort: low', 'Context: 30k',
      'Last compaction: 2 hours ago, at 182k', 'Notes: 1 pending, next now',
    ].join('\n')])
    expect([other, state.status]).toEqual([0, 'idle'])
  })
})

// The session is a real `sleep` named in the lock; Discord is a fake.
describe.skipIf(!process.env.SENTINEL_DIR)('v24 commands to an awake bot', () => {
  const name = `test-awake-${process.pid}`
  const OWNER = '100000000000000001'
  const CHAT = '200000000000000002'
  const MSG = '300000000000000003'
  const run = () => runDirFor(name)
  const lock = () => join(process.env.SENTINEL_DIR!, 'locks', `${name}.lock`)
  const since = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
  const entry = { token: 't', label: 'W' }
  const msg = (key: string, vars: Record<string, string> = {}) => renderMessage(key, { label: 'W', ...vars })
  let sent: string[]
  let replyTo: unknown[]
  let pid: number
  let transcript: string
  let state: ReturnType<typeof newBotState>
  const io = {
    listScreenIds: () => [`1.claude-${name}`],
    captureScreen: () => '',
    notify: async (message: string, _: unknown, to?: unknown) => { sent.push(message); replyTo.push(to) },
    connect: async (_: string, s: any) => { s.status = 'idle' },
    isRegistered: () => true,
    ownerId: () => OWNER,
  }
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) await monitorTick(name, state, io) }
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000)
  const stamp = (path: string, seconds: number) => utimesSync(path, ago(seconds), ago(seconds))
  const signal = (file: string, seconds: number, content = '') => {
    writeFileSync(join(run(), file), content)
    stamp(join(run(), file), seconds)
  }
  /** The turn ended `seconds` ago, with nothing left pending. */
  const turnOver = (seconds: number) => {
    stamp(transcript, seconds)
    signal('turn-ended', seconds)
    signal('stopped-at', seconds)
  }
  /** A command as the hook records it, `seconds` ago, in a turn that is now in flight. */
  const command = (text: string, seconds = 20, extra: object = {}) => {
    signal('command.json', seconds, JSON.stringify({ at: ago(seconds).toISOString(), chat_id: CHAT, message_id: MSG, user_id: OWNER, text, ...extra }))
    stamp(transcript, seconds)
  }
  const running = () => existsSync(lock())
  /** The prompt hook, run by the bot's session. */
  const fromBot = (hook: string, text: string) => asSessionHook(lock(), () => spawnSync('bash', [hook, 'prompt', name], {
    input: JSON.stringify({ prompt: `<channel source="plugin:discord:discord" chat_id="${CHAT}" message_id="${MSG}" user="o" user_id="${OWNER}" ts="t">\n${text}\n</channel>` }),
    // Never the environment this runs in: a bot's token there would send a request.
    env: { PATH: process.env.PATH ?? '', HOME: process.env.SENTINEL_DIR!, SENTINEL_DISCORD_API: 'http://127.0.0.1:1/api/v10' },
  }).stdout.toString())
  /** A message that starts a turn, through the real hook; `record`: seconds ago the transcript got it. */
  const followUp = (record: number) => {
    const hook = join(process.env.SENTINEL_DIR!, 'bot-hook.sh')
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), hook)
    try {
      fromBot(hook, 'and another thing')
    } finally {
      rmSync(hook, { force: true })
    }
    appendFileSync(transcript, JSON.stringify({ type: 'user', timestamp: ago(record).toISOString() }) + '\n')
    stamp(transcript, record)
  }
  const noTurnEnd = () => { for (const file of ['stopped-at', 'turn-ended']) rmSync(join(run(), file)) }

  beforeEach(() => {
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(dirname(lock()), { recursive: true })
    sent = []; replyTo = []
    writeRegistry(name, entry)
    transcript = pinConversation(name)
    const child = Bun.spawn(['sleep', '30'])
    pid = child.pid
    writeFileSync(lock(), `${pid}\n`)
    state = newBotState({ ...entry })
    state.status = 'active'
    state.sessionStartedAt = Date.now() - 2 * 3_600_000
    turnOver(60)
  })
  afterEach(() => {
    try { process.kill(pid, 'SIGKILL') } catch {}
    rmSync(lock(), { force: true })
    rmSync(registryFile(), { force: true })
    rmSync(run(), { recursive: true, force: true })
  })

  test('/status is answered at once, as things stood before its own turn', async () => {
    await tick()
    command('/status', 1)
    await tick()
    expect(existsSync(join(run(), 'command.json'))).toBe(false)
    expect(sent).toEqual([[
      '**W**', 'Awake, started 2 hours ago · idle', "Model: Claude Code's default · effort: Claude Code's default",
      'Context: 30k', 'Last compaction: 2 hours ago, at 182k',
    ].join('\n')])
    expect(replyTo).toEqual([{ chatId: CHAT, messageId: MSG }])
    expect(running()).toBe(true)
  })

  test.skipIf(!hasJq)('/help to an awake bot is left to the daemon by the hook, and ends nothing', async () => {
    const hook = join(process.env.SENTINEL_DIR!, 'bot-hook.sh')
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), hook)
    try {
      expect(fromBot(hook, '/helpme')).not.toContain('the sentinel handles itself')
      expect(existsSync(join(run(), 'command.json'))).toBe(false)
      expect(fromBot(hook, '/HELP now')).toContain('the sentinel handles itself')
    } finally {
      rmSync(hook, { force: true })
    }
    await tick()
    expect(sent).toEqual([helpText('W', false)])
    expect(replyTo).toEqual([{ chatId: CHAT, messageId: MSG }])
    expect(running()).toBe(true)
  })

  test('/status says working, or waiting on background work', async () => {
    appendFileSync(transcript, JSON.stringify({ type: 'user', timestamp: ago(1).toISOString() }) + '\n')
    await tick()
    command('/status', 0)
    await tick()
    expect(sent.at(-1)).toContain('· working\n')
    rmSync(join(run(), 'stopped-at'))
    turnOver(30); rmSync(join(run(), 'stopped-at'))
    await tick()
    command('/status', 0)
    await tick()
    expect(sent.at(-1)).toContain('· waiting on background work\n')
  })

  test('a saved setting ends the session once its turn is over, and is answered once, asleep', async () => {
    command('/model sonnet')
    await tick()
    expect(savedEntry(name).model).toBe('sonnet')
    expect(state.config.model).toBe('sonnet')
    expect([running(), sent.length]).toEqual([true, 0])
    turnOver(2)  // over, but not for 5 seconds yet
    await tick()
    expect(running()).toBe(true)
    turnOver(6)
    await tick()
    expect([running(), sent.length]).toEqual([false, 0])
    await tick(3)
    expect(state.status).toBe('idle')
    expect(sent).toEqual([msg('setting_applied', { changes: 'model `sonnet`', where: ' in the same conversation' })])
    expect(replyTo).toEqual([{ chatId: CHAT, messageId: MSG }])
    expect(state.pendingCommand).toBeUndefined()
    expect(conversationState(run())).toBe('pinned')
  })

  test('two settings in one session make one answer', async () => {
    command('/model opus', 30)
    await tick()
    command('/effort high', 20)
    await tick()
    turnOver(6)
    await tick(2)
    expect(sent).toEqual([msg('setting_applied', { changes: 'model `opus`, effort `high`', where: ' in the same conversation' })])
  })

  test('with background work pending it says the setting waits, and ends nothing', async () => {
    command('/effort low')
    await tick()
    turnOver(2)
    rmSync(join(run(), 'stopped-at'))
    await tick()  // the Stop hook may be between its two files
    expect(sent).toEqual([])
    turnOver(6)
    rmSync(join(run(), 'stopped-at'))
    await tick(2)
    expect(sent).toEqual([msg('setting_later', { changes: 'effort `low`' })])
    turnOver(6)
    await tick()
    expect([running(), sent.length, state.pendingCommand]).toEqual([true, 1, undefined])
  })

  test.skipIf(!hasJq)('a message that starts a turn right after the command\'s is not lost to the restart', async () => {
    command('/model opus')
    await tick()
    turnOver(6)
    followUp(4)  // within the slack of the stop, and the model has written nothing yet
    await tick(3)
    expect([running(), sent]).toEqual([true, []])
    expect(state.pendingCommand).toBeDefined()
    turnOver(6)
    await tick()
    expect(running()).toBe(false)
  })

  test('a new turn is not background work: no answer, and the next idle moment ends the session', async () => {
    command('/effort low')
    await tick()
    turnOver(10)
    rmSync(join(run(), 'stopped-at'))  // as the prompt hook leaves it
    appendFileSync(transcript, JSON.stringify({ type: 'user', timestamp: ago(4).toISOString() }) + '\n')
    stamp(transcript, 4)
    await tick()
    expect([running(), sent]).toEqual([true, []])
    turnOver(6)
    await tick()
    expect(running()).toBe(false)
  })

  test('after 10 minutes with no idle moment it says the same', async () => {
    command('/effort low', 590)
    noTurnEnd()
    await tick()
    expect(sent).toEqual([])
    state.pendingCommand!.at -= 11_000
    await tick(2)
    expect(sent).toEqual([msg('setting_later', { changes: 'effort `low`' })])
    expect(running()).toBe(true)
  })

  test('a session that ends first still gets its answer, once', async () => {
    command('/model haiku')
    await tick()
    process.kill(pid, 'SIGKILL')
    rmSync(lock())
    await tick(3)
    expect(sent).toEqual([msg('setting_applied', { changes: 'model `haiku`', where: ' in the same conversation' })])
  })

  test('after /new the answer does not promise the same conversation', async () => {
    command('/model haiku')
    await tick()
    signal('new', 0)
    await tick(3)
    expect(sent).toContain(msg('setting_applied', { changes: 'model `haiku`', where: '' }))
  })

  test('a command nobody had read when the session ended is run as for a sleeping bot', async () => {
    command('/model fable')
    rmSync(lock())
    await tick(2)
    expect(sent).toEqual([msg('setting_saved', { changes: 'model `fable`' })])
    expect(savedEntry(name).model).toBe('fable')
    expect(existsSync(join(run(), 'command.json'))).toBe(false)
  })

  test('an invalid or unchanged value, or a failed save, is answered at once and ends nothing', async () => {
    command('/model nope!')
    await tick()
    command('/effort default')
    await tick()
    writeFileSync(registryFile(), 'broken')
    command('/model opus')
    await tick()
    turnOver(6)
    await tick()
    expect(sent).toEqual([
      msg('model_invalid', { value: 'nope' }), msg('setting_same', { setting: "effort Claude Code's default" }), msg('setting_failed'),
    ])
    expect(running()).toBe(true)
  })

  test('drops, and logs, a file that is not a command of the owner', async () => {
    const bad: Array<() => void> = [
      () => command('/model opus', 20, { user_id: '999999999999999999' }),
      () => command('/model opus', 20, { chat_id: '1/../2' }),
      () => command('/model opus', 20, { message_id: 7 }),
      () => signal('command.json', 20, '["/model opus"]'),
      () => signal('command.json', 20, 'not json'),
      () => command('/model opus', 20, { pad: 'x'.repeat(70_000) }),
      () => command('hello'),
    ]
    for (const write of bad) {
      since.mark()
      write()
      await tick()
      expect(existsSync(join(run(), 'command.json'))).toBe(false)
      expect(since.read()).toContain(`[${name}] Dropped`)
    }
    expect(sent).toEqual([])
    expect(savedEntry(name)).toEqual(entry)
  })

  test.skipIf(!hasJq)('takes what the hook writes for a message as Discord delivers it', async () => {
    const hook = join(process.env.SENTINEL_DIR!, 'bot-hook.sh')
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), hook)
    try {
      const deliver = (text: string) => fromBot(hook, text)
      for (const text of ['/status', ' /EFFORT\tmax ', '/model\nopus']) {
        const before = sent.length
        expect(deliver(text)).toContain('the sentinel handles itself')
        await tick()
        expect(sent.length).toBe(before + (text === '/status' ? 1 : 0))
      }
      expect(savedEntry(name)).toMatchObject({ effort: 'max', model: 'opus' })
    } finally {
      rmSync(hook, { force: true })
    }
  })

  test('the reload that follows a save leaves the awake bot alone', async () => {
    const calls: string[] = []
    const client = {} as any
    const timer = {} as any
    state.client = client
    state.lockCheckTimer = timer
    command('/model opus')
    await tick()
    const registry = parseRegistry(readFileSync(registryFile(), 'utf8'), { owner_id: '', default_project: '/p' })!
    await applyRegistry(registry.bots as any, new Map([[name, state]]), {
      stopMonitor: () => { calls.push('stop') },
      disconnect: async () => { calls.push('disconnect') },
      connectAndMonitor: async () => { calls.push('connect') },
    })
    expect(calls).toEqual([])
    expect([state.status, state.client, state.lockCheckTimer]).toEqual(['active', client, timer])
    expect(state.config.model).toBe('opus')
    expect(state.pendingCommand).toBeDefined()
    state.client = null
    state.lockCheckTimer = null
  })

  test('a restart of the daemon waits for an answer that is owed', async () => {
    command('/model opus')
    await tick()
    expect(wakingBot(new Map([[name, state]]))).toBe(name)
  })
})

describe('v24 the answer as a reply', () => {
  let calls: Array<{ url: string; init: any }>
  let answer: number
  let spy: ReturnType<typeof spyOn>
  beforeEach(() => {
    calls = []; answer = 200
    spy = spyOn(globalThis, 'fetch').mockImplementation((async (url: any, init: any) => {
      calls.push({ url: String(url), init })
      return new Response('{}', { status: answer })
    }) as any)
  })
  afterEach(() => { spy.mockRestore() })

  test('posts to the command\'s channel as a reply to its message, with a time limit', async () => {
    expect(await sendReply('tok', { chatId: '200000000000000002', messageId: '300000000000000003' }, 'hi')).toBe(true)
    expect(calls.map(c => c.url)).toEqual(['https://discord.com/api/v10/channels/200000000000000002/messages'])
    expect(JSON.parse(calls[0].init.body)).toEqual({ content: 'hi', allowed_mentions: { parse: [] }, message_reference: { message_id: '300000000000000003', fail_if_not_exists: false } })
    expect(calls[0].init.headers.Authorization).toBe('Bot tok')
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal)
  })

  test('says so when Discord refuses or cannot be reached', async () => {
    answer = 403
    expect(await sendReply('tok', { chatId: '200000000000000002', messageId: '300000000000000003' }, 'hi')).toBe(false)
    spy.mockImplementation((async () => { throw new Error('offline') }) as any)
    expect(await sendReply('tok', { chatId: '200000000000000002', messageId: '300000000000000003' }, 'hi')).toBe(false)
  })
})
