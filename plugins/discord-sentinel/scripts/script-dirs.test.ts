// Which directory and which service the scripts act on.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { outer, dir, useSentinelDir } from './test-helpers.ts'

useSentinelDir()

// ── which directory the scripts act on ──────────────────────────────────────

// The functions are taken out of the scripts and called on their own: running the
// scripts without SENTINEL_DIR or without the service switch is not allowed here.
describe('script directory rules', () => {
  const scriptText = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8')
  const fn = (script: string, name: string) =>
    scriptText(script).match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm'))?.[0] ?? ''
  const bashRun = (code: string, args: string[], env: Record<string, string>) => {
    const r = Bun.spawnSync(['/bin/bash', '-c', `set -euo pipefail\n${code}`, 'x', ...args],
      { env: { PATH: process.env.PATH ?? '', ...env }, cwd: outer })
    return { code: r.exitCode, stdout: r.stdout.toString().trimEnd(), stderr: r.stderr.toString() }
  }

  const SHARED = ['add-bot.sh', 'remove-bot.sh', 'uninstall-daemon.sh', 'doctor.sh', 'note.sh']

  test('the scripts share one rule and use it', () => {
    const bodies = SHARED.map(s => fn(s, 'resolve_sentinel_dir'))
    expect(bodies[0]).not.toBe('')
    expect(new Set(bodies).size).toBe(1)
    for (const s of SHARED) {
      expect(scriptText(s)).toMatch(/^ *SENTINEL_DIR="\$\(resolve_sentinel_dir /m)
    }
  })

  for (const [name, envDir, deployed, wanted] of [
    ['the environment wins', '/from/env', true, () => '/from/env'],
    ['a relative value is made absolute', 'rel/dir', true, () => join(outer, 'rel/dir')],
    ['a deployed copy uses its own directory', '', true, () => dir],
    ['otherwise the default', '', false, () => join(outer, 'h/.claude/discord-sentinel')],
  ] as const) {
    test(`resolve_sentinel_dir: ${name}`, () => {
      if (deployed) writeFileSync(join(dir, 'sentinel.ts'), '')
      const env: Record<string, string> = { HOME: join(outer, 'h') }
      if (envDir) env.SENTINEL_DIR = envDir
      const r = bashRun(`${fn('doctor.sh', 'resolve_sentinel_dir')}\nresolve_sentinel_dir "$1"`, [dir], env)
      expect(r.stdout).toBe(wanted())
    })
  }

  const guard = (env: Record<string, string>) => bashRun(
    `${fn('install-daemon.sh', 'resolve_path')}\n${fn('install-daemon.sh', 'check_install_dir')}\ncheck_install_dir "$1" "$2"`,
    [env.TARGET, join(outer, 'h/.claude/discord-sentinel')], env)

  test('install refuses a non-default directory while it would manage the service', () => {
    const r = guard({ TARGET: join(outer, 'elsewhere') })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('set SENTINEL_SKIP_SERVICE=1 to install files only')
  })

  test('install allows any directory when the service is skipped', () => {
    expect(guard({ TARGET: join(outer, 'elsewhere'), SENTINEL_SKIP_SERVICE: '1' }).code).toBe(0)
  })

  for (const spelling of [
    'h/.claude/discord-sentinel', 'h/.claude/discord-sentinel/', 'h//.claude/./discord-sentinel',
    'h/.claude/x/../discord-sentinel', 'link/.claude/discord-sentinel',
  ]) {
    for (const exists of [false, true]) {
      test(`install accepts the default written as ${spelling} (${exists ? 'existing' : 'new'})`, () => {
        mkdirSync(join(outer, exists ? 'h/.claude/discord-sentinel' : 'h'), { recursive: true })
        if (exists) mkdirSync(join(outer, 'h/.claude/x'))
        symlinkSync(join(outer, 'h'), join(outer, 'link'))
        // String concatenation keeps the odd spelling as written.
        expect(guard({ TARGET: `${outer}/${spelling}` })).toMatchObject({ code: 0 })
      })
    }
  }

  for (const other of ['h/.claude/discord-sentinel-canary', 'h/.claude', 'h/.claude/discord-sentinel/../x']) {
    test(`install does not mistake ${other} for the default`, () => {
      expect(guard({ TARGET: `${outer}/${other}` }).code).not.toBe(0)
    })
  }

  test('the guard runs before anything is written', () => {
    const text = scriptText('install-daemon.sh')
    const call = text.search(/^check_install_dir "/m)
    expect(call).toBeGreaterThan(0)
    expect(call).toBeLessThan(text.search(/^mkdir /m))
  })
})

// ── the service belongs to the default directory ────────────────────────────

// Functions are taken out of the scripts and run with stand-ins for the service
// tools: uninstall may not be run here without the service switch.
describe('service ownership', () => {
  const scriptText = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8')
  const fn = (script: string, name: string) =>
    scriptText(script).match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm'))?.[0] ?? ''
  const home = () => join(outer, 'h')
  const defaultDir = () => join(home(), '.claude', 'discord-sentinel')
  const bashRun = (code: string, env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(['/bin/bash', '-c', code], {
      env: { PATH: process.env.PATH ?? '', HOME: home(), ...env }, cwd: outer,
    })
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }

  test('install, uninstall and doctor resolve paths and ownership the same way', () => {
    for (const [name, scripts] of [
      ['resolve_path', ['install-daemon.sh', 'uninstall-daemon.sh', 'doctor.sh']],
      ['service_is_ours', ['uninstall-daemon.sh', 'doctor.sh']],
    ] as const) {
      const bodies = scripts.map(s => fn(s, name))
      expect([name, bodies[0] !== '', new Set(bodies).size]).toEqual([name, true, 1])
    }
  })

  for (const [path, ours] of [
    ['h/.claude/discord-sentinel', true], ['h/.claude/discord-sentinel/', true],
    ['link/.claude/discord-sentinel', true], ['h/.claude/discord-sentinel-canary', false],
    ['h/.claude', false], ['elsewhere', false],
  ] as const) {
    test(`the service ${ours ? 'manages' : 'does not manage'} ${path}`, () => {
      mkdirSync(defaultDir(), { recursive: true })
      symlinkSync(home(), join(outer, 'link'))
      const r = bashRun(`${fn('doctor.sh', 'resolve_path')}\n${fn('doctor.sh', 'service_is_ours')}\n` +
        `service_is_ours '${outer}/${path}'`)
      expect(r.code).toBe(ours ? 0 : 1)
    })
  }

  /** Run uninstall's service section against stand-ins that only record calls. */
  const uninstallService = (sentinelDir: string, env: Record<string, string> = {}) => {
    const text = scriptText('uninstall-daemon.sh')
    const section = text.slice(text.indexOf('if [ "${SENTINEL_SKIP_SERVICE:-}" = "1" ]'),
      text.indexOf('# Kill any running screen sessions'))
    const calls = join(outer, 'calls')
    const r = bashRun([
      'set -euo pipefail',
      `launchctl() { echo "launchctl $*" >>'${calls}'; }`,
      `systemctl() { echo "systemctl $*" >>'${calls}'; }`,
      `rm() { echo "rm $*" >>'${calls}'; }`,
      fn('uninstall-daemon.sh', 'resolve_path'),
      fn('uninstall-daemon.sh', 'service_is_ours'),
      `SENTINEL_DIR='${sentinelDir}'`,
      'OS=Darwin',
      section,
    ].join('\n'), env)
    expect([r.code, r.stderr]).toEqual([0, ''])
    return { stdout: r.stdout, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' }
  }

  test('uninstall leaves the service alone outside the default directory', () => {
    const r = uninstallService(join(outer, 'second'))
    expect(r.calls).toBe('')
    expect(r.stdout).toContain('leaving the service alone')
    expect(r.stdout).toContain(join(outer, 'second'))
  })

  test('uninstall removes the service of the default directory', () => {
    const r = uninstallService(defaultDir())
    expect(r.calls).toContain('launchctl unload')
    expect(r.calls).toContain('com.claude.discord-sentinel.plist')
  })

  test('uninstall leaves even the default service alone when told to', () => {
    expect(uninstallService(defaultDir(), { SENTINEL_SKIP_SERVICE: '1' }).calls).toBe('')
  })

  /** doctor's service check and state, with a service that reports it is running. */
  const doctorService = (sentinelDir: string, env: Record<string, string> = {}) => {
    const calls = join(outer, 'calls')
    const names = ['skip_service', 'resolve_path', 'service_is_ours', 'service_state',
      'unit_kills_sessions', 'check_service']
    const r = bashRun([
      `launchctl() { echo launchctl >>'${calls}'; echo '"PID" = 1;'; }`,
      `systemctl() { echo systemctl >>'${calls}'; }`,
      'uname() { echo Darwin; }',
      'report() { echo "$1 $2 — $3"; }',
      'LAUNCHD_LABEL=x',
      'SYSTEMD_UNIT=x',
      `SENTINEL_DIR='${sentinelDir}'`,
      ...names.map(n => fn('doctor.sh', n)),
      'check_service',
      'service_state',
    ].join('\n'), env)
    return { lines: r.stdout.trim().split('\n'), called: existsSync(calls) }
  }

  test('the systemd unit leaves bot sessions alive when the daemon exits', () => {
    const unit = scriptText('install-daemon.sh').match(/<<SERVICE\n([\s\S]*?)\nSERVICE\n/)![1]
    const service = unit.slice(unit.indexOf('[Service]'), unit.indexOf('[Install]'))
    expect(service.split('\n')).toContain('KillMode=process')
    // The comment sits in an unquoted heredoc: nothing in it may expand.
    for (const line of unit.split('\n').filter(l => l.startsWith('#'))) expect(line).not.toMatch(/[$`\\]/)
  })

  /** The installer's Linux branch, run against stand-ins that record their order. */
  const linuxInstall = (active: boolean) => {
    const text = scriptText('install-daemon.sh')
    const start = text.indexOf('\n  Linux)\n') + '\n  Linux)\n'.length
    const section = text.slice(start, text.indexOf('\n    ;;\n', start))
    const calls = join(outer, 'calls')
    const unit = join(home(), '.config', 'systemd', 'user', 'claude-discord-sentinel.service')
    mkdirSync(join(unit, '..'), { recursive: true })
    writeFileSync(unit, '[Service]\nType=simple\n') // an old unit, without KillMode
    const r = bashRun([
      'set -euo pipefail',
      // Notes, at each call, whether the unit on disk already has the new setting.
      'systemctl() {',
      `  if grep -qx 'KillMode=process' '${unit}'; then echo "new: $*"; else echo "old: $*"; fi >>'${calls}'`,
      `  case "$*" in *is-active*) return ${active ? 0 : 3} ;; esac`,
      '}',
      `loginctl() { echo "loginctl $*" >>'${calls}'; }`,
      'BUN_PATH=/b/bun',
      `SENTINEL_DIR='${defaultDir()}'`,
      'USER=someone',
      section,
    ].join('\n'))
    expect([r.code, r.stderr]).toEqual([0, ''])
    return readFileSync(calls, 'utf8').trim().split('\n').filter(c => !c.startsWith('loginctl'))
  }
  const SERVICE = 'claude-discord-sentinel'

  test('the new unit is loaded before a running service is stopped', () => {
    expect(linuxInstall(true)).toEqual([
      'new: --user daemon-reload',
      `new: --user is-active ${SERVICE}`,
      `new: --user stop ${SERVICE}`,
      `new: --user enable ${SERVICE}.service`,
      `new: --user start ${SERVICE}.service`,
    ])
  })

  test('a service that is not running is not stopped', () => {
    expect(linuxInstall(false)).toEqual([
      'new: --user daemon-reload',
      `new: --user is-active ${SERVICE}`,
      `new: --user enable ${SERVICE}.service`,
      `new: --user start ${SERVICE}.service`,
    ])
  })

  test('the installer decides about the service before reaching any of it', () => {
    const text = scriptText('install-daemon.sh')
    const linux = text.indexOf('\n  Linux)\n')
    const skipExit = text.search(/^  echo "SENTINEL_SKIP_SERVICE=1 — files installed/m)
    expect(skipExit).toBeGreaterThan(0)
    expect(skipExit).toBeLessThan(linux)
    expect(text.search(/^check_install_dir "/m)).toBeLessThan(skipExit)
  })

  const STALE_UNIT =
    'WARN service — the service unit ends bot sessions whenever the daemon restarts; run /update to rewrite it'
  /** doctor's service check on Linux, against a unit file in the temporary HOME. */
  const linuxService = (unit: string | null,
    opts: { sentinelDir?: string; env?: Record<string, string>; active?: boolean } = {}) => {
    const units = join(home(), '.config', 'systemd', 'user')
    mkdirSync(units, { recursive: true })
    if (unit !== null) writeFileSync(join(units, 'claude-discord-sentinel.service'), unit)
    const calls = join(outer, 'calls')
    const names = ['have', 'skip_service', 'resolve_path', 'service_is_ours', 'service_state',
      'unit_kills_sessions', 'check_service']
    const r = bashRun([
      `systemctl() { echo "$*" >>'${calls}'; return ${opts.active === false ? 3 : 0}; }`,
      'uname() { echo Linux; }',
      'report() { echo "$1 $2 — $3"; }',
      scriptText('doctor.sh').match(/^SYSTEMD_UNIT=.*$/m)![0],
      `SENTINEL_DIR='${opts.sentinelDir ?? defaultDir()}'`,
      ...names.map(n => fn('doctor.sh', n)),
      'check_service',
    ].join('\n'), opts.env)
    expect(r.stderr).toBe('')
    return {
      lines: r.stdout.trim().split('\n'),
      calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
    }
  }
  const unitWith = (line: string) => `[Service]\nType=simple\n${line}\nRestart=always\n`

  for (const [name, line] of [
    ['no KillMode', ''], ['a commented KillMode', '# KillMode=process'],
    ['KillMode=control-group', 'KillMode=control-group'],
  ]) {
    test(`doctor warns about a unit with ${name}`, () => {
      const r = linuxService(unitWith(line))
      expect(r.lines).toEqual([STALE_UNIT])
      // Only the running state is asked of systemctl; the unit is read as a file.
      expect(r.calls).toEqual(['--user is-active --quiet claude-discord-sentinel'])
    })
  }

  for (const line of ['KillMode=process', ' KillMode = process ']) {
    test(`doctor accepts a unit with ${JSON.stringify(line)}`, () => {
      expect(linuxService(unitWith(line)).lines).toEqual(['PASS service — the daemon service is running'])
    })
  }

  test('doctor says nothing about a unit that is not installed', () => {
    expect(linuxService(null).lines).toEqual(['PASS service — the daemon service is running'])
  })

  test('a stopped service is reported before its unit', () => {
    const r = linuxService(unitWith(''), { active: false })
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toStartWith('FAIL service — the daemon service is not running')
  })

  test('the unit is not checked under the service switch or from another directory', () => {
    expect(linuxService(unitWith(''), { env: { SENTINEL_SKIP_SERVICE: '1' } }).lines)
      .toEqual(['WARN service — skipped'])
    expect(linuxService(unitWith(''), { sentinelDir: join(outer, 'second') }).lines)
      .toEqual(['WARN service — this directory is not the one the service manages'])
  })

  test('doctor does not describe the live service from another directory', () => {
    expect(doctorService(join(outer, 'second'))).toEqual({
      lines: ['WARN service — this directory is not the one the service manages', 'unknown'],
      called: false,
    })
  })

  test('doctor reports the service from the default directory', () => {
    expect(doctorService(defaultDir())).toEqual({
      lines: ['PASS service — the daemon service is running', 'running'],
      called: true,
    })
  })

  test('doctor says skipped under the service switch', () => {
    expect(doctorService(join(outer, 'second'), { SENTINEL_SKIP_SERVICE: '1' }))
      .toEqual({ lines: ['WARN service — skipped', 'unknown'], called: false })
  })
})
