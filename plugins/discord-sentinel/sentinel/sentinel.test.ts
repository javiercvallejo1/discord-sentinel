/**
 * Tests for the pure helpers in sentinel.ts.
 *
 * Run from the plugin root:   SENTINEL_DIR=$(mktemp -d) bun test
 * SENTINEL_DIR must point at scratch space because sentinel.ts creates its
 * locks/logs/personalities directories as soon as it is imported.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildBotSettings,
  buildSpawnWrapper,
  buildWakePrompt,
  chooseResume,
  claudeLaunchLine,
  FAILURE_TYPES,
  hasResumableSession,
  isOwnerDm,
  isValidBotName,
  launchInScreen,
  matchScreenSessions,
  normalizePermissionMode,
  parseRegistry,
  projectSessionsDir,
  pruneLogs,
  quitScreen,
  readSessionPin,
  redactSecrets,
  renderMessage,
  resolveClaudeBin,
  runDirFor,
  spawnSession,
} from './sentinel.ts'

const CLAUDE = '/usr/local/bin/claude'
const PROJECT = '/Users/someone/Documents/verinext/lsa'
const ENCODED = '-Users-someone-Documents-verinext-lsa'

describe('projectSessionsDir', () => {
  test('mirrors Claude Code: every non-alphanumeric character becomes "-"', () => {
    expect(projectSessionsDir('/srv/gpt_compliance.logs/v2 beta', '/home/u/.claude'))
      .toBe('/home/u/.claude/projects/-srv-gpt-compliance-logs-v2-beta')
  })

  test('ignores a trailing slash, since Claude resolves cwd without one', () => {
    expect(projectSessionsDir(PROJECT + '/', '/home/u/.claude'))
      .toBe(projectSessionsDir(PROJECT, '/home/u/.claude'))
  })
})

describe('hasResumableSession', () => {
  let claudeDir: string
  beforeEach(() => { claudeDir = mkdtempSync(join(tmpdir(), 'claude-home-')) })
  afterEach(() => { rmSync(claudeDir, { recursive: true, force: true }) })

  test('is false when the project has never had a session', () => {
    expect(hasResumableSession(PROJECT, claudeDir)).toBe(false)
  })

  test('is false when the project dir survives but every .jsonl was swept', () => {
    // What Claude Code's 30-day session cleanup leaves behind: only memory/ remains.
    mkdirSync(join(claudeDir, 'projects', ENCODED, 'memory'), { recursive: true })
    writeFileSync(join(claudeDir, 'projects', ENCODED, 'memory', 'MEMORY.md'), '')
    expect(hasResumableSession(PROJECT, claudeDir)).toBe(false)
  })

  test('is true when a session .jsonl exists under the encoded project dir', () => {
    mkdirSync(join(claudeDir, 'projects', ENCODED), { recursive: true })
    writeFileSync(join(claudeDir, 'projects', ENCODED, '19255c65-9cf3-4773-88a1-305e76667808.jsonl'), '{}\n')
    expect(hasResumableSession(PROJECT, claudeDir)).toBe(true)
  })
})

describe('claudeLaunchLine', () => {
  test('always launches with the discord channel and skip-permissions flags', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' } })).toBe(
      "exec '/usr/local/bin/claude' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions"
    )
  })

  test('appends --continue only when there is a conversation to continue', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' } })).not.toContain('--continue')
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'continue' } })).toBe(
      "exec '/usr/local/bin/claude' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions --continue"
    )
  })

  test('shell-escapes a single quote in the claude binary path', () => {
    expect(claudeLaunchLine({ claudeBin: "/Users/o'brien/bin/claude", resume: { kind: 'fresh' } })).toBe(
      "exec '/Users/o'\\''brien/bin/claude' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions"
    )
  })
})

describe('claudeLaunchLine model pinning', () => {
  test('omits --model when the bot has no model configured', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' } })).not.toContain('--model')
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, model: '' })).not.toContain('--model')
  })

  test('pins the session to the configured model, shell-quoted, ahead of the channel flags', () => {
    // The [1m] context-window suffix is a shell glob pattern — it must be quoted.
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, model: 'claude-fable-5-1[1m]' })).toBe(
      "exec '/usr/local/bin/claude' --model 'claude-fable-5-1[1m]' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions"
    )
  })

  test('keeps --model and --continue together when both apply', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'continue' }, model: 'opus' })).toBe(
      "exec '/usr/local/bin/claude' --model 'opus' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions --continue"
    )
  })
})

describe('claudeLaunchLine effort override', () => {
  test('omits --effort when the bot has no effort configured', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, model: 'opus' })).not.toContain('--effort')
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, model: 'opus', effort: '' })).not.toContain('--effort')
  })

  test('passes the configured effort, shell-quoted, after --model and ahead of the channel flags', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'continue' }, model: 'opus[1m]', effort: 'xhigh' })).toBe(
      "exec '/usr/local/bin/claude' --model 'opus[1m]' --effort 'xhigh' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions --continue"
    )
  })

  test('passes --effort on its own when no model is pinned', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, effort: 'high' })).toBe(
      "exec '/usr/local/bin/claude' --effort 'high' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions"
    )
  })
})

describe('claudeLaunchLine session options', () => {
  test('keeps --continue after the model and effort overrides', () => {
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'continue' }, model: 'opus[1m]', effort: 'xhigh' })).toBe(
      "exec '/usr/local/bin/claude' --model 'opus[1m]' --effort 'xhigh' --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions --continue")
  })

  test('resumes the pinned session with a permission mode, settings file and wake prompt, the prompt last', () => {
    expect(claudeLaunchLine({
      claudeBin: CLAUDE, resume: { kind: 'pinned', sessionId: '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9' },
      permissionMode: 'auto', settingsPath: '/s/run/a/settings.json', wakePromptPath: '/s/run/a/wake.txt',
    })).toBe(
      "exec '/usr/local/bin/claude' --channels plugin:discord@claude-plugins-official --permission-mode 'auto' --settings '/s/run/a/settings.json' --resume '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9' -- \"$(cat '/s/run/a/wake.txt')\"")
  })

  test('normalises the permission mode before building the flag', () => {
    const typo = claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, permissionMode: 'atuo' })
    expect(typo).toContain("--permission-mode 'manual'")
    expect(typo).not.toContain('--dangerously-skip-permissions')
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, permissionMode: 'bypassPermissions' }))
      .toContain('--dangerously-skip-permissions')
  })

  test('shell-escapes a single quote in the settings and wake prompt paths', () => {
    const line = claudeLaunchLine({
      claudeBin: CLAUDE, resume: { kind: 'fresh' },
      settingsPath: "/home/o'brien/settings.json", wakePromptPath: "/home/o'brien/wake.txt",
    })
    expect(line).toContain("--settings '/home/o'\\''brien/settings.json'")
    expect(line).toEndWith("-- \"$(cat '/home/o'\\''brien/wake.txt')\"")
  })
})

describe('normalizePermissionMode', () => {
  test('defaults to bypass, which may also be spelled bypassPermissions', () => {
    expect(normalizePermissionMode(undefined)).toBe('bypass')
    expect(normalizePermissionMode('bypass')).toBe('bypass')
    expect(normalizePermissionMode('bypassPermissions')).toBe('bypass')
  })

  test('keeps each supported mode', () => {
    for (const mode of ['auto', 'acceptEdits', 'manual', 'dontAsk', 'plan']) {
      expect(normalizePermissionMode(mode)).toBe(mode as any)
    }
  })

  test('treats a JSON null as not set', () => {
    expect(normalizePermissionMode(null)).toBe('bypass')
  })

  test('treats anything else as manual, never as bypass', () => {
    for (const bad of ['atuo', '', 'Bypass', false, 0]) {
      expect(normalizePermissionMode(bad as any)).toBe('manual')
    }
  })
})

describe('buildSpawnWrapper session options', () => {
  test('drops the Claude Code session markers right after PATH, before entering the project', () => {
    const lines = buildSpawnWrapper(wrapperOptions()).split('\n')
    const path = lines.findIndex(l => l.startsWith('export PATH='))
    const unset = lines.indexOf(
      'unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_CHILD_NOTES_DIR CLAUDE_CODE_SESSION_ID ' +
      'CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_PID'
    )
    expect(unset).toBe(path + 1)
    expect(lines.findIndex(l => l.startsWith('cd '))).toBeGreaterThan(unset)
  })

  test('carries the permission mode, resume choice, settings file and wake prompt into the launch line', () => {
    const resume = { kind: 'pinned', sessionId: '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9' }
    const script = buildSpawnWrapper(wrapperOptions({
      config: { token: 'tok', label: 'agent-1', permission_mode: 'auto' },
      resume, settingsPath: '/s/run/a/settings.json', wakePromptPath: '/s/run/a/wake.txt',
    }))
    expect(script.trimEnd().split('\n').at(-1)).toBe(claudeLaunchLine({
      claudeBin: CLAUDE, resume: resume as any, permissionMode: 'auto',
      settingsPath: '/s/run/a/settings.json', wakePromptPath: '/s/run/a/wake.txt',
    }))
    expect(script).not.toContain('--dangerously-skip-permissions')
  })
})

describe('buildSpawnWrapper effort', () => {
  test('carries the bot effort into the launch line', () => {
    const script = buildSpawnWrapper({
      botName: 'agent-1',
      config: { token: 't', label: 'Agent 1', model: 'opus', effort: 'xhigh' },
      project: '/home/u/proj',
      channelDir: '/home/u/.claude/channels/discord-agent-1',
      claudeBin: CLAUDE,
      ownerId: '1',
      lockPath: '/tmp/agent-1.lock',
      resume: { kind: 'fresh' },
    })
    expect(script).toContain("--model 'opus' --effort 'xhigh' --channels")
  })
})

// ── Registry parsing ──────────────────────────────────────────────────────────
const DEFAULTS = { owner_id: '', default_project: '/home/u/Documents' }

describe('parseRegistry', () => {
  test('returns null for text that is not a JSON object, so the caller keeps its bots', () => {
    expect(parseRegistry('{ "agent-1": { "token": "t", ', DEFAULTS)).toBeNull()
    expect(parseRegistry('[]', DEFAULTS)).toBeNull()
    expect(parseRegistry('', DEFAULTS)).toBeNull()
  })

  test('splits _config from the bot entries', () => {
    const parsed = parseRegistry(JSON.stringify({
      _config: { owner_id: '42', default_project: '/srv/app' },
      'agent-1': { token: 't1', label: 'agent-1' },
    }), DEFAULTS)
    expect(parsed).toEqual({
      config: { owner_id: '42', default_project: '/srv/app' },
      bots: { 'agent-1': { token: 't1', label: 'agent-1' } },
    })
  })

  test('falls back to the defaults when _config is missing or its project is empty', () => {
    expect(parseRegistry('{}', DEFAULTS)!.config).toEqual(DEFAULTS)
    expect(parseRegistry('{"_config":{"owner_id":"","default_project":""}}', DEFAULTS)!.config).toEqual(DEFAULTS)
  })

  test('an owner cleared in the file is cleared, not replaced by the previous one', () => {
    const previous = { owner_id: '42', default_project: '/srv/app' }
    expect(parseRegistry('{"_config":{"owner_id":""}}', previous)!.config.owner_id).toBe('')
  })
})

// ── Who may start a session ───────────────────────────────────────────────────
describe('isOwnerDm', () => {
  const dm = (id: string, extra = {}) => ({ author: { id }, channel_type: 1, ...extra })

  test('accepts a DM from the owner', () => {
    expect(isOwnerDm(dm('42'), '42')).toBe(true)
    expect(isOwnerDm({ author: { id: '42' } }, '42')).toBe(true)
  })

  test('rejects everyone while no owner is configured', () => {
    expect(isOwnerDm(dm('42'), '')).toBe(false)
  })

  test('rejects other users, bots and non-DM channels', () => {
    expect(isOwnerDm(dm('7'), '42')).toBe(false)
    expect(isOwnerDm(dm('42', { author: { id: '42', bot: true } }), '42')).toBe(false)
    expect(isOwnerDm(dm('42', { channel_type: 0 }), '42')).toBe(false)
  })
})

// ── Screen sessions ───────────────────────────────────────────────────────────
describe('matchScreenSessions', () => {
  const MAC = 'There are screens on:\n\t71706.claude-agent-10\t(Detached)\n\t71703.claude-agent-1\t(Detached)\n2 Sockets in /var/folders/x.\n'
  const LINUX = 'There is a screen on:\n\t2211.claude-agent-1\t(11/26/2026 01:02:03 PM)\t(Detached)\n1 Socket in /run/screen/S-u.\n'

  test('returns only the session whose name matches exactly, never a longer name with the same prefix', () => {
    expect(matchScreenSessions(MAC, 'claude-agent-1')).toEqual(['71703.claude-agent-1'])
    expect(matchScreenSessions(MAC, 'claude-agent-10')).toEqual(['71706.claude-agent-10'])
    expect(matchScreenSessions(MAC, 'claude-agent')).toEqual([])
  })

  test('reads the Linux listing, which carries a date column', () => {
    expect(matchScreenSessions(LINUX, 'claude-agent-1')).toEqual(['2211.claude-agent-1'])
  })

  test('returns nothing when no session is listed', () => {
    expect(matchScreenSessions('No Sockets found in /var/folders/x.\n', 'claude-agent-1')).toEqual([])
  })
})

// ── Spawn wrapper ─────────────────────────────────────────────────────────────
const wrapperOptions = (overrides = {}) => ({
  botName: 'agent-1',
  config: { token: 'tok', label: 'agent-1' },
  project: '/srv/app',
  channelDir: '/home/u/.claude/channels/discord-agent-1',
  claudeBin: CLAUDE,
  ownerId: '42',
  lockPath: '/home/u/.claude/discord-sentinel/locks/agent-1.lock',
  resume: { kind: 'fresh' },
  ...overrides,
})

describe('buildSpawnWrapper', () => {
  test('records its own PID as the lock, atomically, after entering the project and before exec', () => {
    const lines = buildSpawnWrapper(wrapperOptions()).split('\n')
    const cd = lines.findIndex(l => l.startsWith("cd '/srv/app' ||"))
    const lock = lines.indexOf(
      "echo $$ > '/home/u/.claude/discord-sentinel/locks/agent-1.lock.tmp' && " +
      "mv '/home/u/.claude/discord-sentinel/locks/agent-1.lock.tmp' '/home/u/.claude/discord-sentinel/locks/agent-1.lock'"
    )
    const exec = lines.findIndex(l => l.startsWith('exec '))
    expect(cd).toBeGreaterThan(0)
    expect(lock).toBeGreaterThan(cd)
    expect(exec).toBeGreaterThan(lock)
  })

  test('exports the approval variables only when the bot has an approval channel', () => {
    expect(buildSpawnWrapper(wrapperOptions())).not.toContain('DISCORD_APPROVE_')
    const withApproval = buildSpawnWrapper(wrapperOptions({ config: { token: 'tok', label: 'agent-1', approval_channel: '99' } }))
    expect(withApproval).toContain("export DISCORD_APPROVE_CHANNEL_ID='99'")
    expect(withApproval).toContain("export DISCORD_APPROVE_USER_ID='42'")
  })
})

// ── Names, secrets and logs ───────────────────────────────────────────────────
describe('isValidBotName', () => {
  test('accepts letters, digits, "-" and "_" after a leading letter or digit', () => {
    expect(isValidBotName('agent-1')).toBe(true)
  })

  test('rejects names that are empty, unsafe in a path or shell, or over 64 characters', () => {
    for (const bad of ['', '../x', 'a b', '-lead', 'a/b', 'x'.repeat(65)]) expect(isValidBotName(bad)).toBe(false)
  })
})

describe('redactSecrets', () => {
  test('replaces anything shaped like a Discord token', () => {
    const shaped = 'M'.repeat(24) + '.' + 'a'.repeat(6) + '.' + 'b'.repeat(27)
    expect(redactSecrets(`login failed: ${shaped}`)).toBe('login failed: [REDACTED]')
  })

  test('replaces known secrets whatever their shape', () => {
    expect(redactSecrets('token abc123 rejected', ['abc123'])).toBe('token [REDACTED] rejected')
  })

  test('ignores an empty known secret', () => {
    expect(redactSecrets('Session ended — reclaiming gateway', [''])).toBe('Session ended — reclaiming gateway')
  })
})

describe('pruneLogs', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-logs-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('removes only daily logs older than the retention window', () => {
    const today = `sentinel-${new Date().toISOString().slice(0, 10)}.log`
    for (const name of ['sentinel-2026-01-01.log', today, 'hook.log']) writeFileSync(join(dir, name), 'x\n')
    expect(pruneLogs(dir, Date.parse('2026-12-01T00:00:00Z'))).toEqual(['sentinel-2026-01-01.log'])
    expect(existsSync(join(dir, 'sentinel-2026-01-01.log'))).toBe(false)
    expect(existsSync(join(dir, today))).toBe(true)
    expect(existsSync(join(dir, 'hook.log'))).toBe(true)
  })

  test('returns nothing when the logs directory does not exist', () => {
    expect(pruneLogs(join(dir, 'missing'), Date.now())).toEqual([])
  })
})

// ── Run directory ─────────────────────────────────────────────────────────────
const UUID = '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9'

describe('runDirFor', () => {
  test('is run/<bot> under the sentinel directory, which defaults to SENTINEL_DIR', () => {
    expect(runDirFor('agent-1', '/s')).toBe('/s/run/agent-1')
    if (process.env.SENTINEL_DIR) {
      expect(runDirFor('agent-1')).toBe(join(process.env.SENTINEL_DIR, 'run', 'agent-1'))
    }
  })
})

describe('chooseResume', () => {
  const pin = { sessionId: UUID, transcriptPath: '/t.jsonl', source: 'startup', at: 1 }

  test('resumes the pinned session while its transcript exists', () => {
    expect(chooseResume({ pinFileExists: true, pin, transcriptExists: true, projectHasSessions: true })).toEqual({ kind: 'pinned', sessionId: pin.sessionId })
  })

  test('starts fresh, never --continue, when a pin file exists but cannot be resumed', () => {
    expect(chooseResume({ pinFileExists: true, pin, transcriptExists: false, projectHasSessions: true })).toEqual({ kind: 'fresh' })
    expect(chooseResume({ pinFileExists: true, pin: null, transcriptExists: false, projectHasSessions: true })).toEqual({ kind: 'fresh' })
  })

  test('without a pin file, continues the project conversation if there is one', () => {
    expect(chooseResume({ pinFileExists: false, pin: null, transcriptExists: false, projectHasSessions: true })).toEqual({ kind: 'continue' })
    expect(chooseResume({ pinFileExists: false, pin: null, transcriptExists: false, projectHasSessions: false })).toEqual({ kind: 'fresh' })
  })
})

describe('buildBotSettings', () => {
  const commands = (entries: unknown[]) => (entries as any[]).flatMap(e => e.hooks.map((h: any) => h.command))

  test('wires the session hooks to the deployed hook script, shell-quoted', () => {
    const s = buildBotSettings({ sentinelDir: "/home/o'brien/s", botName: 'agent-1', approval: false })
    expect(Object.keys(s.hooks)).toEqual(['SessionStart', 'Stop', 'StopFailure'])
    expect(JSON.stringify(s)).toContain(`'/home/o'\\\\''brien/s/bot-hook.sh' session-start 'agent-1'`)
    expect((s.hooks.StopFailure as any[]).map(e => e.matcher)).toEqual([...FAILURE_TYPES])
  })

  test('matches the contract shape', () => {
    const hook = (command: string) => [{ type: 'command', command }]
    const failure = (type: string) => ({ matcher: type, hooks: hook(`'/s/bot-hook.sh' stop-failure 'agent-1' ${type}`) })
    expect(buildBotSettings({ sentinelDir: '/s', botName: 'agent-1', approval: true })).toEqual({
      permissions: { allow: ["Bash(touch '/s/run/agent-1/sleep')"] },
      hooks: {
        SessionStart: [{ matcher: '', hooks: hook("'/s/bot-hook.sh' session-start 'agent-1'") }],
        Stop: [{ hooks: hook("'/s/bot-hook.sh' stop 'agent-1'") }],
        StopFailure: ['rate_limit', 'authentication_failed', 'billing_error', 'model_not_found'].map(failure),
        PreToolUse: [{ matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit', hooks: hook("'/s/discord-approve.sh'") }],
      },
    })
  })

  test('adds the approval hook only when the bot has approval enabled', () => {
    const off = buildBotSettings({ sentinelDir: '/s', botName: 'a', approval: false })
    expect(commands(Object.values(off.hooks).flat()).join()).not.toContain('discord-approve')
    expect(Object.keys(buildBotSettings({ sentinelDir: '/s', botName: 'a', approval: true }).hooks)).toContain('PreToolUse')
  })
})

// The deployed hook script and the daemon have to agree on paths and formats.
const hasJq = spawnSync('jq', ['--version']).error === undefined

describe('bot-hook.sh contract', () => {
  let root: string
  let dir: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sentinel-hook-'))
    dir = join(root, "o'brien s")  // needs quoting
    mkdirSync(dir)
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), join(dir, 'bot-hook.sh'))
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  // Runs the generated SessionStart command exactly as written, through a shell.
  const sessionStart = (input: object) => {
    const settings = buildBotSettings({ sentinelDir: dir, botName: 'test-hook', approval: false })
    const command = (settings.hooks.SessionStart as any[])[0].hooks[0].command
    return { settings, output: spawnSync('bash', ['-c', command], { input: JSON.stringify(input) }).stdout.toString() }
  }

  test('the allowed command is the one the hook tells the model to run for /sleep', () => {
    const { settings, output } = sessionStart({ source: 'startup' })
    const told = output.match(/then run exactly: (.*)$/m)![1]
    expect(settings.permissions.allow).toEqual([`Bash(${told})`])
  })

  test.skipIf(!hasJq)('the session.json the hook writes is read back as the pin', () => {
    sessionStart({ session_id: UUID, transcript_path: '/t.jsonl', source: 'startup' })
    const pin = readSessionPin(runDirFor('test-hook', dir))
    expect(pin).toMatchObject({ sessionId: UUID, transcriptPath: '/t.jsonl', source: 'startup' })
    expect(pin!.at).toBeGreaterThan(0)
  })
})

describe('readSessionPin', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-pin-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const valid = { session_id: UUID, transcript_path: '/t.jsonl', source: 'resume', at: '2026-01-01T00:00:00Z' }
  const write = (value: unknown) =>
    writeFileSync(join(dir, 'session.json'), typeof value === 'string' ? value : JSON.stringify(value))

  test('takes "at" from the file mtime in milliseconds, not from the JSON', () => {
    write(valid)
    const mtime = Date.parse('2026-11-30T12:00:00.500Z')
    utimesSync(join(dir, 'session.json'), mtime / 1000, mtime / 1000)
    const pin = readSessionPin(dir)!
    expect(pin).toMatchObject({ sessionId: UUID, transcriptPath: '/t.jsonl', source: 'resume' })
    expect(Math.abs(pin.at - mtime)).toBeLessThan(1)
  })

  test('returns null when there is no file', () => {
    expect(readSessionPin(dir)).toBeNull()
    expect(readSessionPin(join(dir, 'missing'))).toBeNull()
  })

  test('returns null for text that is not a JSON object', () => {
    for (const bad of ['', '{ "session_id":', 'null', '"text"', '[]']) {
      write(bad)
      expect(readSessionPin(dir)).toBeNull()
    }
  })

  test('returns null when session_id is not a UUID', () => {
    for (const id of ['../../x', '', `${UUID}'; rm -rf x`, 42, undefined]) {
      write({ ...valid, session_id: id })
      expect(readSessionPin(dir)).toBeNull()
    }
  })

  test('returns null when transcript_path is missing or empty', () => {
    for (const path of [undefined, '', 7]) {
      write({ ...valid, transcript_path: path })
      expect(readSessionPin(dir)).toBeNull()
    }
  })
})

// ── Wake prompt ───────────────────────────────────────────────────────────────
describe('buildWakePrompt', () => {
  const message = { chatId: '111', messageId: '222', author: 'owner', content: 'hello\nthere $HOME', attachmentCount: 0 }
  const expected = (attachments: string) =>
    '[discord-sentinel] You were just woken by a Discord DM. It arrived before this session connected, so it will not come through the channel again. Handle it now and answer with the Discord reply tool.\n' +
    '\n' +
    'chat_id: 111\n' +
    'message_id: 222\n' +
    'from: owner\n' +
    `attachments: ${attachments}\n` +
    'message:\n' +
    'hello\nthere $HOME\n' +
    '\n' +
    'After answering, call fetch_messages once for this chat_id to catch anything sent while you were starting.'

  // toBe also pins down the missing trailing newline: $(cat …) would strip one.
  test('is the contract text, with the message verbatim', () => {
    expect(buildWakePrompt(message)).toBe(expected('0'))
  })

  test('says how to fetch attachments when there are some', () => {
    expect(buildWakePrompt({ ...message, attachmentCount: 2 })).toBe(expected('2 (use download_attachment with the ids above)'))
  })
})

// ── Launching in screen (needs the real `screen` binary) ─────────────────────
const hasScreen = spawnSync('screen', ['-v']).error === undefined
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const listed = (screenName: string) =>
  matchScreenSessions(spawnSync('screen', ['-ls']).stdout.toString(), screenName)

describe.skipIf(!hasScreen)('launchInScreen', () => {
  let dir: string
  let fakeClaude: string
  let pids: number[]
  const name = `claude-zztest${process.pid}`
  const sibling = `${name}0`  // shares the prefix, like agent-1 and agent-10

  const launch = async (screenName: string, bin = fakeClaude) => {
    const lockPath = join(dir, `${screenName}.lock`)
    const wrapper = join(dir, `spawn-${screenName}.sh`)
    writeFileSync(wrapper, buildSpawnWrapper(wrapperOptions({ project: dir, claudeBin: bin, lockPath })), { mode: 0o700 })
    const pid = await launchInScreen(screenName, wrapper, lockPath, 6)
    if (pid) pids.push(pid)
    return pid
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-screen-'))
    fakeClaude = join(dir, 'fake-claude')
    // Stands in for claude: stays alive, as one process, until the test ends it.
    writeFileSync(fakeClaude, '#!/bin/bash\nread -t 30\n', { mode: 0o755 })
    pids = []
  })
  afterEach(() => {
    quitScreen(name)
    quitScreen(sibling)
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch {} }
    rmSync(dir, { recursive: true, force: true })
  })

  test('returns the PID of the launched process and leaves it in the lock file', async () => {
    const pid = await launch(name)
    expect(pid).not.toBeNull()
    expect(alive(pid!)).toBe(true)
    expect(readFileSync(join(dir, `${name}.lock`), 'utf8').trim()).toBe(String(pid))
    // The wrapper's own PID became the launched program through exec.
    expect(spawnSync('ps', ['-o', 'command=', '-p', String(pid)]).stdout.toString())
      .toContain(`${fakeClaude} --channels`)
  })

  test('returns null and leaves no lock or session when the process dies at once', async () => {
    const dying = join(dir, 'dying-claude')
    writeFileSync(dying, '#!/bin/bash\nexit 1\n', { mode: 0o755 })
    expect(await launch(name, dying)).toBeNull()
    expect(existsSync(join(dir, `${name}.lock`))).toBe(false)
    expect(listed(name)).toEqual([])
  })

  test('quitting a session ends it and leaves a session with a longer, same-prefix name running', async () => {
    const pid = await launch(name)
    const siblingPid = await launch(sibling)
    expect(pid).not.toBeNull()
    expect(siblingPid).not.toBeNull()
    quitScreen(name)
    expect(listed(name)).toEqual([])
    expect(listed(sibling)).toHaveLength(1)
    expect(alive(siblingPid!)).toBe(true)
  })

  test('quitting a session that is not running leaves the same-prefix session alone', async () => {
    const siblingPid = await launch(sibling)
    expect(siblingPid).not.toBeNull()
    quitScreen(name)
    expect(listed(sibling)).toHaveLength(1)
    expect(alive(siblingPid!)).toBe(true)
  })
})

// ── Choosing the claude binary ────────────────────────────────────────────────
describe('resolveClaudeBin', () => {
  const saved = process.env.SENTINEL_CLAUDE_BIN
  afterEach(() => {
    if (saved === undefined) delete process.env.SENTINEL_CLAUDE_BIN
    else process.env.SENTINEL_CLAUDE_BIN = saved
  })

  test('prefers SENTINEL_CLAUDE_BIN, read at call time', () => {
    process.env.SENTINEL_CLAUDE_BIN = '/tmp/one/claude'
    expect(resolveClaudeBin()).toBe('/tmp/one/claude')
    process.env.SENTINEL_CLAUDE_BIN = '/tmp/two/claude'
    expect(resolveClaudeBin()).toBe('/tmp/two/claude')
  })

  test('falls back to an installed claude', () => {
    delete process.env.SENTINEL_CLAUDE_BIN
    expect(resolveClaudeBin()).toEndWith('claude')
    expect(resolveClaudeBin()).not.toContain('/tmp/')
  })
})

describe('renderMessage', () => {
  test('renders the wake acknowledgement', () => {
    expect(renderMessage('wake_ack', { label: 'Agent 1' })).toBe(
      "Waking **Agent 1**… I'll answer your message as soon as I'm up.\n\nSend **/sleep** to end the session.")
  })

  test('inserts values literally, in a single pass', () => {
    expect(renderMessage('wake_ack', { label: "$& $' {label}" })).toStartWith("Waking **$& $' {label}**…")
  })
})

// ── Spawning a session (real `screen`, fake claude) ───────────────────────────
const mode = (path: string) => statSync(path).mode & 0o777
const waitForFile = async (path: string) => {
  for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise(r => setTimeout(r, 50))
  return readFileSync(path, 'utf8')
}
/** The arguments a fake claude recorded. It writes `done` after them. */
const recordedArgs = async (dir: string) => {
  await waitForFile(join(dir, 'done'))
  return readFileSync(join(dir, 'args'), 'utf8').split('\0').filter(Boolean)
}
const recordAndStay = (dir: string) =>
  `printf '%s\\0' "$@" > '${dir}/args'\npwd > '${dir}/done'\nexec sleep 30\n`
const quitAndKill = (screenName: string, pid: number | null) => {
  quitScreen(screenName)
  if (pid) { try { process.kill(pid, 'SIGKILL') } catch {} }
}

// These write run/<bot>/ into the sentinel directory, so never into a real one.
describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('spawnSession', () => {
  let dir: string
  let project: string
  let pid: number | null
  const run = () => runDirFor('test-wake')
  const config = (extra = {}) => ({ token: 't', label: 'Test Wake', project, ...extra })
  const wake = (content: string) => ({ chatId: '1', messageId: '2', author: 'owner', content, attachmentCount: 0 })
  const logged = () => {
    const logs = join(process.env.SENTINEL_DIR!, 'logs')
    return readdirSync(logs).map(f => readFileSync(join(logs, f), 'utf8')).join('')
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-spawn-'))
    project = join(dir, 'project')
    pid = null
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
  })
  afterEach(() => {
    quitAndKill('claude-test-wake', pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(run(), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  // Review Focus 1 — wake text arrives verbatim and executes nothing
  test('hands the waking DM to claude byte for byte, without executing any of it', async () => {
    const marker = join(dir, 'marker')
    const content = 'run `$(touch ' + marker + ')` "now" \'please\'\nsecond line; $HOME'
    pid = await spawnSession('test-wake', config(), wake(content))
    expect(pid).not.toBeNull()
    const args = await recordedArgs(dir)
    expect(args.at(-1)).toBe(buildWakePrompt(wake(content)))
    expect(args.at(-2)).toBe('--')
    expect(args).toContain(join(run(), 'settings.json'))
    expect(existsSync(marker)).toBe(false)
    expect(mode(join(run(), 'wake.txt'))).toBe(0o600)
    expect(logged()).toContain('[test-wake] Launch: ')
    expect(logged()).not.toContain('second line')
  }, 20000)

  test('prepares a private run directory and clears what the last session left', async () => {
    mkdirSync(run(), { recursive: true })
    chmodSync(run(), 0o755)
    for (const name of ['sleep', 'failure.json', 'stopped-at', 'wake.txt']) writeFileSync(join(run(), name), 'old')
    writeFileSync(join(run(), 'settings.json'), 'old', { mode: 0o644 })
    pid = await spawnSession('test-wake', config({ approval_channel: '99' }))
    expect(pid).not.toBeNull()
    const args = await recordedArgs(dir)
    expect(args).not.toContain('--')
    for (const name of ['sleep', 'failure.json', 'stopped-at', 'wake.txt']) expect(existsSync(join(run(), name))).toBe(false)
    expect(mode(run())).toBe(0o700)
    expect(mode(join(run(), 'settings.json'))).toBe(0o600)
    expect(JSON.parse(readFileSync(join(run(), 'settings.json'), 'utf8')))
      .toEqual(buildBotSettings({ sentinelDir: process.env.SENTINEL_DIR!, botName: 'test-wake', approval: true }))
  }, 20000)

  test('resumes the pinned conversation and keeps the pin', async () => {
    const transcript = join(dir, `${UUID}.jsonl`)
    writeFileSync(transcript, '{}\n')
    mkdirSync(run(), { recursive: true })
    const pin = JSON.stringify({ session_id: UUID, transcript_path: transcript, source: 'startup' })
    writeFileSync(join(run(), 'session.json'), pin)
    pid = await spawnSession('test-wake', config())
    expect(pid).not.toBeNull()
    const args = await recordedArgs(dir)
    expect(args.slice(args.indexOf('--resume'))).toEqual(['--resume', UUID])
    expect(readFileSync(join(run(), 'session.json'), 'utf8')).toBe(pin)
    expect(logged()).toContain('[test-wake] Launch: pinned 0d0dc3f5 · permission bypass')
  }, 20000)
})

// A pinned launch that dies. It runs in its own process with HOME in a temp
// directory (homedir() cannot be redirected once a process is running), so that
// the project can have another conversation that --continue would pick.
describe.skipIf(!hasScreen)('spawnSession after a pinned launch dies', () => {
  let dir: string
  let pid: number | null
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-ladder-')); pid = null })
  afterEach(() => {
    quitAndKill('claude-test-ladder', pid)
    rmSync(dir, { recursive: true, force: true })
  })

  test('launches once more fresh, never with --continue, still handing over the DM', async () => {
    const home = join(dir, 'home')
    const sentinelDir = join(dir, 'sentinel')
    const project = join(dir, 'project')
    const transcript = join(dir, `${UUID}.jsonl`)
    const sessions = projectSessionsDir(project, join(home, '.claude'))
    const run = runDirFor('test-ladder', sentinelDir)
    for (const d of [sessions, run, project]) mkdirSync(d, { recursive: true })
    writeFileSync(transcript, '{}\n')
    writeFileSync(join(sessions, 'other.jsonl'), '{}\n')
    writeFileSync(join(run, 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    writeFileSync(join(dir, 'fake-claude'),
      `#!/bin/bash\necho "$*" >> '${dir}/launches'\ncase " $* " in *" --resume "*) exit 1;; esac\n${recordAndStay(dir)}`,
      { mode: 0o755 })
    writeFileSync(join(dir, 'spawn.ts'), `
      import { hasResumableSession, spawnSession } from ${JSON.stringify(join(import.meta.dir, 'sentinel.ts'))}
      const project = ${JSON.stringify(project)}
      const pid = await spawnSession('test-ladder', { token: 't', label: 'Test Ladder', project },
        { chatId: '1', messageId: '2', author: 'owner', content: 'hi', attachmentCount: 0 })
      console.log(JSON.stringify({ pid, resumable: hasResumableSession(project) }))
      process.exit(0)
    `)

    const child = spawnSync(process.execPath, [join(dir, 'spawn.ts')], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, HOME: home, SENTINEL_DIR: sentinelDir, SENTINEL_CLAUDE_BIN: join(dir, 'fake-claude') },
      timeout: 25000,
    })
    const result = JSON.parse(child.stdout.toString())
    pid = result.pid
    expect(result.resumable).toBe(true)  // --continue would have had something to pick
    expect(pid).not.toBeNull()
    const args = await recordedArgs(dir)
    expect(args).not.toContain('--resume')
    expect(args).not.toContain('--continue')
    expect(args.at(-1)).toContain('message:\nhi\n')
    const launches = (await waitForFile(join(dir, 'launches'))).match(/--channels/g)
    expect(launches).toHaveLength(2)
    expect(readFileSync(join(dir, 'launches'), 'utf8')).toContain(`--resume ${UUID}`)
  }, 30000)
})

