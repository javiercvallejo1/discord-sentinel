// install-daemon.sh and uninstall-daemon.sh.
import { describe, expect, test, beforeEach } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { outer, mode, useSentinelDir, standIn } from './test-helpers.ts'

useSentinelDir()

// ── install-daemon.sh and uninstall-daemon.sh ───────────────────────────────

describe('install and uninstall', () => {
  const REPO_PLUGIN = join(import.meta.dir, '..')
  let plugin: string // temporary copy of the plugin tree
  let home: string // temporary HOME, which must stay empty
  let target: string // temporary SENTINEL_DIR
  let tripwires: string

  type Entry = { src: string; dst: string; mode: number }
  const manifest = (): Entry[] =>
    readFileSync(join(plugin, 'sentinel', 'runtime-files.txt'), 'utf8')
      .split('\n')
      .map(line => line.replace(/#.*/, ''))
      .filter(line => line.trim())
      .map(line => {
        const [src, dst, mode] = line.split('\t')
        return { src, dst, mode: parseInt(mode, 8) }
      })

  beforeEach(() => {
    plugin = join(outer, 'plugin')
    home = join(outer, 'home')
    target = join(outer, 'install')
    tripwires = join(outer, 'tripwires')
    for (const d of [join(plugin, 'sentinel'), join(plugin, 'scripts'), home, tripwires]) {
      mkdirSync(d, { recursive: true })
    }
    copyFileSync(join(REPO_PLUGIN, 'sentinel', 'runtime-files.txt'), join(plugin, 'sentinel', 'runtime-files.txt'))
    for (const { src } of manifest()) {
      copyFileSync(join(REPO_PLUGIN, src), join(plugin, src))
      // Wrong on purpose: the installer has to apply the manifest's mode.
      chmodSync(join(plugin, src), 0o700)
    }
    for (const script of ['install-daemon.sh', 'uninstall-daemon.sh']) {
      copyFileSync(join(import.meta.dir, script), join(plugin, 'scripts', script))
      chmodSync(join(plugin, 'scripts', script), 0o755)
    }
    // Anything that would reach the service, Claude Code or the network records
    // the attempt instead.
    for (const tool of ['launchctl', 'systemctl', 'loginctl', 'claude', 'bun', 'curl']) {
      standIn(join(tripwires, tool), `#!/bin/bash\necho "${tool} $*" >>"\${0%/*}/../tripped.log"\n`)
    }
  })

  /** The only way these tests run the two scripts: all four switches set. */
  function run(script: string, args: string[] = [], opts: { direct?: boolean } = {}) {
    const r = Bun.spawnSync([...(opts.direct ? [] : ['/bin/bash']), script, ...args], {
      env: {
        PATH: `${tripwires}:${process.env.PATH ?? ''}`,
        HOME: home,
        SENTINEL_DIR: target,
        SENTINEL_SKIP_SERVICE: '1',
        SENTINEL_SKIP_DEPS: '1',
      },
      cwd: outer,
      timeout: 15_000,
    })
    expect(readdirSync(home)).toEqual([])
    expect(existsSync(join(outer, 'tripped.log'))).toBe(false)
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }
  const install = (opts?: { direct: boolean }) => run(join(plugin, 'scripts', 'install-daemon.sh'), [plugin], opts)
  const uninstall = (opts?: { direct: boolean }) => run(join(plugin, 'scripts', 'uninstall-daemon.sh'), [], opts)

  const put = (path: string, text: string, fileMode = 0o644) => {
    mkdirSync(join(target, path, '..'), { recursive: true })
    writeFileSync(join(target, path), text)
    chmodSync(join(target, path), fileMode)
  }
  const read = (path: string) => readFileSync(join(target, path), 'utf8')

  test('installs every manifest entry with its mode', () => {
    // Run directly, for the shebang and the mode.
    const r = install({ direct: true })
    expect(r.code).toBe(0)
    expect(manifest().length).toBeGreaterThanOrEqual(10)
    for (const { src, dst, mode: wanted } of manifest()) {
      expect([dst, read(dst)]).toEqual([dst, readFileSync(join(plugin, src), 'utf8')])
      expect([dst, mode(join(target, dst))]).toEqual([dst, wanted])
    }
  })

  const STATE_DIRS = ['locks', 'logs', 'personalities', 'run']

  test('creates private directories and bots.json', () => {
    install()
    for (const d of ['.', ...STATE_DIRS]) expect([d, mode(join(target, d))]).toEqual([d, 0o700])
    expect(mode(join(target, 'bots.json'))).toBe(0o600)
    expect(JSON.parse(read('bots.json'))).toEqual({ _config: { owner_id: '', default_project: '' } })
  })

  test('upgrades an existing install without touching user data', () => {
    chmodSync(outer, 0o755)
    put('bots.json', '{"_config":{"owner_id":"1"}}\n')
    put('personalities/x.md', 'me\n')
    put('sentinel-lock.sh', 'old\n', 0o755)
    put('session-start-hook.sh', 'old\n', 0o755)
    put('logs/a.log', 'a\n')
    put('logs/b.log', 'b\n')
    put('sentinel.ts', 'old\n', 0o600)
    for (const d of STATE_DIRS) {
      mkdirSync(join(target, d), { recursive: true })
      chmodSync(join(target, d), 0o755)
    }
    chmodSync(target, 0o755)

    expect(install().code).toBe(0)
    expect(install().code).toBe(0)

    expect(existsSync(join(target, 'sentinel-lock.sh'))).toBe(false)
    expect(existsSync(join(target, 'session-start-hook.sh'))).toBe(false)
    expect(read('bots.json')).toBe('{"_config":{"owner_id":"1"}}\n')
    expect(mode(join(target, 'bots.json'))).toBe(0o600)
    expect(read('personalities/x.md')).toBe('me\n')
    expect(read('sentinel.ts')).not.toBe('old\n')
    expect(mode(join(target, 'sentinel.ts'))).toBe(0o644)
    for (const f of ['logs/a.log', 'logs/b.log']) expect(mode(join(target, f))).toBe(0o600)
    for (const d of ['.', ...STATE_DIRS]) expect([d, mode(join(target, d))]).toEqual([d, 0o700])
  })

  test('copies what the manifest says, skipping comments and blank lines', () => {
    writeFileSync(join(plugin, 'extra file.txt'), 'extra\n')
    writeFileSync(join(plugin, 'sentinel', 'runtime-files.txt'),
      '# a comment\n\nsentinel/runtime-files.txt\truntime-files.txt\t644\n' +
      '   # indented comment\nextra file.txt\textra\t600') // no final newline
    const r = install()
    expect(r.code).toBe(0)
    expect(read('extra')).toBe('extra\n')
    expect(mode(join(target, 'extra'))).toBe(0o600)
    expect(existsSync(join(target, 'sentinel.ts'))).toBe(false)
  })

  for (const missing of ['scripts/doctor.sh', 'bun.lock']) {
    test(`a missing source (${missing}) is an error and nothing is written`, () => {
      rmSync(join(plugin, missing))
      const r = install()
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain(missing)
      expect(existsSync(target)).toBe(false)
    })
  }

  test('fails clearly without a manifest', () => {
    rmSync(join(plugin, 'sentinel', 'runtime-files.txt'))
    const r = install()
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('runtime-files.txt')
  })

  for (const line of [
    'package.json\t../escape\t644',
    '../package.json\tpackage.json\t644',
    'package.json\tbots.json\t644',
    'package.json\tpackage.json',
    'package.json\tpackage.json\tu+x',
  ]) {
    test(`refuses the manifest line ${JSON.stringify(line)}`, () => {
      writeFileSync(join(plugin, 'sentinel', 'runtime-files.txt'), line + '\n')
      const r = install()
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain('runtime-files.txt')
      expect(existsSync(join(outer, 'escape'))).toBe(false)
    })
  }

  for (const [name, runUninstall] of [
    ['from the plugin', () => uninstall({ direct: true })], // for the shebang and the mode
    ['as the deployed copy', () => run(join(target, 'uninstall'))],
  ] as const) {
    test(`uninstall ${name} removes deployed files and keeps bot data`, () => {
      install()
      put('personalities/x.md', 'me\n')
      put('run/test-agent/session.json', '{}\n')
      put('logs/a.log', 'a\n')
      put('notes.txt', 'mine\n')
      const bots = read('bots.json')
      const deployed = manifest().map(e => e.dst)

      expect(runUninstall().code).toBe(0)

      expect(deployed.filter(f => existsSync(join(target, f)))).toEqual([])
      expect(read('bots.json')).toBe(bots)
      expect(read('personalities/x.md')).toBe('me\n')
      expect(read('run/test-agent/session.json')).toBe('{}\n')
      expect(read('logs/a.log')).toBe('a\n')
      expect(read('notes.txt')).toBe('mine\n')
    })
  }

  test('uninstall never removes bot data, whatever the deployed manifest says', () => {
    install()
    put('personalities/x.md', 'me\n')
    put('runtime-files.txt', 'a\tbots.json\t600\nb\tpersonalities/x.md\t644\nc\t../home\t644\n')
    expect(uninstall().code).toBe(0)
    expect(existsSync(join(target, 'bots.json'))).toBe(true)
    expect(read('personalities/x.md')).toBe('me\n')
  })

  test('uninstall ignores comments in the manifest', () => {
    install()
    put('keep', 'k\n')
    put('gone', 'g\n')
    put('also-gone', 'g\n')
    put('runtime-files.txt', '# x\tkeep\t644\n  #\tkeep\t644\n\na\tgone\t644 # note\nb\talso-gone\t644')
    expect(uninstall().code).toBe(0)
    expect(existsSync(join(target, 'keep'))).toBe(true)
    expect(existsSync(join(target, 'gone'))).toBe(false)
    expect(existsSync(join(target, 'also-gone'))).toBe(false)
  })

  test('uninstall of an install without a manifest uses the plugin manifest', () => {
    install()
    rmSync(join(target, 'runtime-files.txt'))
    expect(uninstall().code).toBe(0)
    expect(existsSync(join(target, 'sentinel.ts'))).toBe(false)
    expect(existsSync(join(target, 'bots.json'))).toBe(true)
  })
})
