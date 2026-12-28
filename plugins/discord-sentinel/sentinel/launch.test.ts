// The launch line, the spawn wrapper, launching in screen and finding claude.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildStatus,
  buildBotSettings,
  buildSpawnWrapper,
  claudeLaunchLine,
  launchInScreen,
  newBotState,
  normalizePermissionMode,
  quitScreen,
  resolveClaudeBin,
  sessionMessagesProblem,
  WAKE_PROMPT,
} from './sentinel.ts'
import { CLAUDE, wrapperOptions, hasScreen, alive, listed, mode } from './test-helpers.ts'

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
      permissionMode: 'auto', settingsPath: '/s/run/a/settings.json', wake: true,
    })).toBe(
      "exec '/usr/local/bin/claude' --channels plugin:discord@claude-plugins-official --permission-mode 'auto' --settings '/s/run/a/settings.json' --resume '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9' -- '" + WAKE_PROMPT + "'")
  })

  test('normalises the permission mode before building the flag', () => {
    const typo = claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, permissionMode: 'atuo' })
    expect(typo).toContain("--permission-mode 'manual'")
    expect(typo).not.toContain('--dangerously-skip-permissions')
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, permissionMode: 'bypassPermissions' }))
      .toContain('--dangerously-skip-permissions')
  })

  test('shell-escapes a single quote in the settings path', () => {
    const line = claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, settingsPath: "/home/o'brien/settings.json" })
    expect(line).toContain("--settings '/home/o'\\''brien/settings.json'")
  })

  // The DM would be readable in `ps`: only a fixed prompt goes on the command line.
  test('ends with the fixed wake prompt, quoted as it stands, when a DM woke the bot', () => {
    const line = claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' }, wake: true })
    expect(line).toEndWith(`-- '${WAKE_PROMPT}'`)
    expect(line).not.toContain('$(')
    expect(claudeLaunchLine({ claudeBin: CLAUDE, resume: { kind: 'fresh' } })).not.toContain(' -- ')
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
      resume, settingsPath: '/s/run/a/settings.json', wake: true,
    }))
    expect(script.trimEnd().split('\n').at(-1)).toBe(claudeLaunchLine({
      claudeBin: CLAUDE, resume: resume as any, permissionMode: 'auto',
      settingsPath: '/s/run/a/settings.json', wake: true,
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
    expect(script).toContain("--model 'opus' --effort 'xhigh' --name 'bot-agent-1' --channels")
  })
})

// ── 2.3: the name of a bot's own conversations ───────────────────────────────
describe('v23 name', () => {
  const line = (resume: any) => buildSpawnWrapper(wrapperOptions({ resume, config: { token: 't', label: 'A', model: 'opus', effort: 'high' } }))
    .trimEnd().split('\n').at(-1)!

  test('names a new conversation bot-<name>, before the channel flags', () => {
    expect(line({ kind: 'fresh' })).toContain("--model 'opus' --effort 'high' --name 'bot-agent-1' --channels ")
    expect(line({ kind: 'fresh', why: 'reset' })).toContain("--name 'bot-agent-1' --channels ")
  })

  test('never names a conversation it resumes or continues', () => {
    expect(line({ kind: 'continue' })).not.toContain('--name')
    expect(line({ kind: 'pinned', sessionId: '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9' })).not.toContain('--name')
  })
})

// ── 2.7: a copy of the owner's session ────────────────────────────────────────
test('a bot on a copy may answer the owner without asking, and nothing more', () => {
  const allow = (taken?: boolean) => buildBotSettings({ sentinelDir: '/s', botName: 'test-a', approval: false, taken }).permissions.allow
  const discord = ['reply', 'react', 'edit_message', 'fetch_messages'].map(tool => `mcp__plugin_discord_discord__${tool}`)
  expect(allow(true)).toEqual([...allow(), ...discord])
  expect(allow(false)).toEqual(allow())
  expect(allow().join()).not.toContain('mcp__')
})

// ── 2.3: messages from other sessions ────────────────────────────────────────
describe('v23 session_messages', () => {
  const settings = (sessionMessages: unknown) => buildBotSettings({ sentinelDir: '/s', botName: 'test-a', approval: false, sessionMessages }) as any

  test('writes crossSessionInbound for accept and refuse, and nothing otherwise', () => {
    expect(settings('accept').crossSessionInbound).toBe('accept')
    expect(settings('refuse').crossSessionInbound).toBe('refuse')
    for (const value of [undefined, null, 'Accept', 'yes', true, 1, ['accept']]) {
      expect(settings(value)).not.toHaveProperty('crossSessionInbound')
    }
  })

  test('says one thing about a value it ignores', () => {
    expect(sessionMessagesProblem('test-a', 'always')).toBe('[test-a] session_messages must be "accept" or "refuse" — ignored')
    for (const value of [undefined, null, 'accept', 'refuse']) expect(sessionMessagesProblem('test-a', value)).toBeNull()
  })

  test('is in status.json', () => {
    const status = (session_messages?: string) => buildStatus({
      version: '2.3.0', pid: 1, startedAt: 0, now: 0, defaultProject: '/p',
      bots: new Map([['test-a', newBotState({ token: 't', label: 'A', ...(session_messages ? { session_messages } : {}) })]]),
    }).bots['test-a'].session_messages
    expect([status('accept'), status('refuse'), status(), status('nonsense')]).toEqual(['accept', 'refuse', 'default', 'default'])
  })
})

describe('buildSpawnWrapper', () => {
  test('records its own PID as the lock, atomically, after entering the project and before exec', () => {
    const lines = buildSpawnWrapper(wrapperOptions()).split('\n')
    const cd = lines.findIndex(l => l.startsWith("cd '/srv/app' ||"))
    // The umask is the subshell's alone: claude must not inherit it. $$ is still the wrapper.
    const lock = lines.indexOf(
      "( umask 077; echo $$ > '/home/u/.claude/discord-sentinel/locks/agent-1.lock.tmp' ) && " +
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
    expect(statSync(join(dir, `${name}.lock`)).mode & 0o777).toBe(0o600)
    // The wrapper's own PID became the launched program through exec. A new
    // conversation is named after the bot.
    expect(spawnSync('ps', ['-o', 'command=', '-p', String(pid)]).stdout.toString())
      .toContain(`${fakeClaude} --name bot-agent-1 --channels`)
  })

  // Its own wrapper: the process named in the lock is gone before the lock is
  // written, so no liveness check can catch it alive.
  test('returns null and leaves no lock or session when the process dies at once', async () => {
    const lockPath = join(dir, `${name}.lock`)
    const wrapper = join(dir, 'dead.sh')
    writeFileSync(wrapper, `#!/bin/bash\ntrue & pid=$!\nwait $pid\necho $pid > '${lockPath}'\nexec sleep 30\n`, { mode: 0o700 })
    expect(await launchInScreen(name, wrapper, lockPath, 6)).toBeNull()
    expect(existsSync(lockPath)).toBe(false)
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

describe('buildSpawnWrapper for a named project', () => {
  test('goes into the folder without creating it', () => {
    const lines = buildSpawnWrapper(wrapperOptions({ project: '/srv/work', createProject: false })).split('\n')
    expect(lines.some(l => l.startsWith('mkdir -p'))).toBe(false)
    expect(lines.some(l => l.startsWith("cd '/srv/work' ||"))).toBe(true)
  })

  test('still creates the folder of the default project', () => {
    expect(buildSpawnWrapper(wrapperOptions({ project: '/srv/app' })).split('\n')).toContain("mkdir -p '/srv/app'")
  })
})
