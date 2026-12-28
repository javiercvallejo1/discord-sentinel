// Small pure helpers: registry, names, logs, messages, screen listings and startup.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  appendFileSync,
  chmodSync,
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
  isOwnerDm,
  isValidBotName,
  listScreenIds,
  matchScreenSessions,
  parseRegistry,
  pruneLogs,
  redactSecrets,
  renderMessage,
  selfCheckDaemon,
  resolveSentinelDir,
  updateAllowlist,
  usableBots,
} from './sentinel.ts'
import { mode, logsSince } from './test-helpers.ts'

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

  // A removed owner must stop being authorised.
  test('a missing owner_id is empty, never one carried over', () => {
    const previous = { owner_id: '42', default_project: '/home/u/Documents' }
    for (const text of ['{}', '{"_config":{}}', '{"_config":null}', '{"_config":{"default_project":"/x"}}']) {
      expect(parseRegistry(text, previous)!.config.owner_id).toBe('')
    }
  })

  test('"check_updates": false turns the daily update check off; anything else leaves it on', () => {
    expect(parseRegistry('{"_config":{"check_updates":false}}', DEFAULTS)!.config.check_updates_off).toBe(true)
    for (const value of ['true', '"false"', '0', 'null']) {
      expect(parseRegistry(`{"_config":{"check_updates":${value}}}`, DEFAULTS)!.config.check_updates_off).toBeUndefined()
    }
  })

  // JSON.parse rounds an unquoted snowflake to some other id.
  test('accepts an owner_id and a default_project only as text', () => {
    const parsed = parseRegistry('{"_config":{"owner_id":123456789012345678,"default_project":7}}', DEFAULTS)!
    expect(parsed.config).toEqual({ ...DEFAULTS, owner_id_malformed: true })
  })

  test('tells a malformed owner_id from a cleared one', () => {
    const config = (value: string) => parseRegistry(`{"_config":{"owner_id":${value}}}`, DEFAULTS)!.config
    for (const cleared of ['""', 'null']) expect(config(cleared).owner_id_malformed).toBeUndefined()
    expect(parseRegistry('{"_config":{}}', DEFAULTS)!.config.owner_id_malformed).toBeUndefined()
    expect(parseRegistry('{}', DEFAULTS)!.config.owner_id_malformed).toBeUndefined()
    for (const bad of ['42', '0', 'false', 'true', '["42"]', '{}']) {
      expect(config(bad)).toMatchObject({ owner_id: '', owner_id_malformed: true })
    }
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

describe('renderMessage', () => {
  test('renders the wake acknowledgement', () => {
    expect(renderMessage('wake_ack', { label: 'Agent 1' })).toBe(
      "Waking **Agent 1**… I'll answer your message as soon as I'm up.\n\nSend **/sleep** to end the session.")
  })

  test('inserts values literally, in a single pass', () => {
    expect(renderMessage('wake_ack', { label: "$& $' {label}" })).toStartWith("Waking **$& $' {label}**…")
  })
})

describe('logsSince (test helper)', () => {
  test('returns only what was written after the mark, whichever file grew', () => {
    const logs = mkdtempSync(join(tmpdir(), 'sentinel-logs-since-'))
    try {
      writeFileSync(join(logs, 'a.log'), 'old a\n')
      writeFileSync(join(logs, 'b.log'), 'old b\n')
      const since = logsSince(() => logs)
      since.mark()
      expect(since.read()).toBe('')
      appendFileSync(join(logs, 'a.log'), 'new a\n')   // the file that is not listed last
      expect(since.read()).toBe('new a\n')
      appendFileSync(join(logs, 'b.log'), 'new b\n')
      writeFileSync(join(logs, 'c.log'), 'new c\n')    // a file created after the mark
      expect(since.read()).toBe('new a\nnew b\nnew c\n')
    } finally {
      rmSync(logs, { recursive: true, force: true })
    }
  })

  test('reads nothing from a directory that does not exist', () => {
    const since = logsSince(() => join(tmpdir(), `sentinel-no-such-logs-${process.pid}`))
    since.mark()
    expect(since.read()).toBe('')
  })
})

describe('listScreenIds', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-ls-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const fake = (body: string) => {
    writeFileSync(join(dir, 'screen'), `#!/bin/bash\n${body}\n`, { mode: 0o755 })
    return join(dir, 'screen')
  }
  const listing = "printf 'There is a screen on:\\n\\t71703.claude-test-a\\t(Detached)\\n1 Socket in /x.\\n'"

  test('lists session ids, even when screen exits non-zero', () => {
    expect(listScreenIds(fake(listing))).toEqual(['71703.claude-test-a'])
    expect(listScreenIds(fake(`${listing}; exit 1`))).toEqual(['71703.claude-test-a'])
  })

  test('is empty when screen says there are no sessions', () => {
    expect(listScreenIds(fake("echo 'No Sockets found in /x.'; exit 1"))).toEqual([])
  })

  test('is null when the listing cannot be trusted', () => {
    expect(listScreenIds(fake('exit 0'))).toBeNull()                         // empty
    expect(listScreenIds(fake(`${listing}; exec sleep 5`), 300)).toBeNull()  // timed out, partial output
    expect(listScreenIds(fake(`${listing}; kill -9 $$`))).toBeNull()         // killed
    expect(listScreenIds(fake("echo 'Cannot open your terminal'; exit 1"))).toBeNull()
    expect(listScreenIds(join(dir, 'missing'))).toBeNull()                   // cannot run
  })
})

// ── Hardening ─────────────────────────────────────────────────────────────────
describe('usableBots', () => {
  test('loads the good entries and names each one it skips, without its value', () => {
    const { bots, problems } = usableBots({
      'agent-1': { token: 't1', label: 'A' },
      'agent-2': null,
      'agent-3': 'secret-string',
      'agent-4': ['secret-in-array'],
      'agent-5': { label: 'no token' },
      'agent-6': { token: 12345 },
      '../test-evil': { token: 'secret-evil' },
      'agent-7': { token: 't7', label: 'B' },
    } as any)
    expect(Object.keys(bots)).toEqual(['agent-1', 'agent-7'])
    expect(problems).toHaveLength(6)
    for (const name of ['agent-2', 'agent-3', 'agent-4', 'agent-5', 'agent-6', '../test-evil']) {
      expect(problems.filter(p => p.includes(JSON.stringify(name)))).toHaveLength(1)
    }
    expect(problems.join()).not.toContain('secret')
    expect(problems.join()).not.toContain('12345')
  })
})

describe('updateAllowlist', () => {
  test('adds the owner when missing, leaving other entries', () => {
    expect(updateAllowlist(['7'], '42', '')).toEqual(['7', '42'])
    expect(updateAllowlist(undefined, '42', '')).toEqual(['42'])
  })

  test('replaces the previous owner when the owner changes', () => {
    expect(updateAllowlist(['7', '41', '8'], '42', '41')).toEqual(['7', '8', '42'])
    expect(updateAllowlist(['41', '42'], '42', '41')).toEqual(['42'])
  })

  test('is null when nothing has to change', () => {
    expect(updateAllowlist(['42', '7'], '42', '')).toBeNull()
    expect(updateAllowlist(['42'], '42', '42')).toBeNull()
  })

  test('takes the previous owner out when the owner is cleared', () => {
    expect(updateAllowlist(['7', '41'], '', '41')).toEqual(['7'])
  })

  test('changes nothing when no owner is or was configured', () => {
    expect(updateAllowlist(['41'], '', '')).toBeNull()
    expect(updateAllowlist(['7'], '', '41')).toBeNull()
  })
})

describe('resolveSentinelDir', () => {
  test('treats an empty value as unset and makes a relative one absolute', () => {
    expect(resolveSentinelDir(undefined, '/home/u')).toBe('/home/u/.claude/discord-sentinel')
    expect(resolveSentinelDir('', '/home/u')).toBe('/home/u/.claude/discord-sentinel')
    expect(resolveSentinelDir('/srv/s/', '/home/u')).toBe('/srv/s')
    expect(resolveSentinelDir('rel/s', '/home/u')).toBe(join(process.cwd(), 'rel/s'))
  })
})

describe('importing sentinel.ts', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-import-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const run = (code: string, env: Record<string, string>) => spawnSync(process.execPath, ['-e',
    `const m = await import(${JSON.stringify(join(import.meta.dir, 'sentinel.ts'))}); ${code}; process.exit(0)`,
  ], { cwd: join(import.meta.dir, '..'), env: { PATH: process.env.PATH!, HOME: join(dir, 'home'), ...env } })

  test('writes nothing, with or without SENTINEL_DIR', () => {
    mkdirSync(join(dir, 'home'))
    expect(run('', { SENTINEL_DIR: join(dir, 'sentinel') }).status).toBe(0)
    expect(run('', {}).status).toBe(0)
    expect(readdirSync(dir)).toEqual(['home'])
    expect(existsSync(join(dir, 'home', '.claude'))).toBe(false)  // bun may add its own caches
  })

  test('creates private directories only when something has to be written', () => {
    const sentinelDir = join(dir, 'sentinel')
    mkdirSync(join(sentinelDir, 'logs'), { recursive: true })
    chmodSync(join(sentinelDir, 'logs'), 0o755)
    const r = run('m.createSentinelDirs()', { SENTINEL_DIR: sentinelDir })
    expect(r.status).toBe(0)
    expect(readdirSync(sentinelDir).sort()).toEqual(['locks', 'logs', 'personalities', 'run'])
    for (const name of ['locks', 'logs', 'personalities', 'run']) expect(mode(join(sentinelDir, name))).toBe(0o700)
  })
})

describe('--selfcheck', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-check-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const root = join(import.meta.dir, '..')

  test('prints the version and exits without starting or writing anything', () => {
    const r = spawnSync(process.execPath, [join(import.meta.dir, 'sentinel.ts'), '--selfcheck'], {
      cwd: root, timeout: 20000,
      env: { PATH: process.env.PATH!, HOME: join(dir, 'home'), SENTINEL_DIR: join(dir, 'sentinel') },
    })
    expect(r.status).toBe(0)
    expect(r.stdout.toString()).toBe(`${JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version}\n`)
    expect(existsSync(join(dir, 'sentinel'))).toBe(false)
    expect(existsSync(join(dir, 'home', '.claude'))).toBe(false)
  }, 30000)

  test('selfCheckDaemon accepts a daemon that loads and rejects one that does not', async () => {
    await selfCheckDaemon(root, join(import.meta.dir, 'sentinel.ts'))
    writeFileSync(join(dir, 'broken.ts'), 'const = nonsense\n')
    await expect(selfCheckDaemon(dir, join(dir, 'broken.ts'))).rejects.toThrow()
    writeFileSync(join(dir, 'missing-dep.ts'), "import 'no-such-package-here'\n")
    await expect(selfCheckDaemon(dir, join(dir, 'missing-dep.ts'))).rejects.toThrow()
  }, 30000)
})
