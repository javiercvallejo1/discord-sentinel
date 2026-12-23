// The setup of the doctor.sh tests: a temporary install with stand-ins for every tool doctor calls.
import { expect, beforeEach } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { outer, standIn } from './test-helpers.ts'

export const REPO_PLUGIN = join(import.meta.dir, '..')
// Deliberately not token-shaped: only reading bots.json can reveal it.
export const TOKEN = 'test-secret-token-value'
// Assembled so that no token-shaped literal sits in the repository.
export const SHAPED = 'M'.repeat(24) + '.' + 'a'.repeat(6) + '.' + 'b'.repeat(27)

export let target: string // the temporary install doctor looks at
export let home: string
export let project: string
export let fakes: string

export const put = (path: string, text: string, fileMode = 0o600) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, fileMode)
}
export const inTarget = (path: string) => join(target, path)
/** A stand-in tool. A body that needs a file of the test finds it beside its own folder: "${0%/*}/..". */
export const fake = (name: string, body: string) => standIn(join(fakes, name), `#!/bin/bash\n${body}\n`)
export const sibling = (name: string) => join(outer, name)

export type Bot = Record<string, unknown>
export const writeBots = (bots: Record<string, Bot>, config: Bot = { owner_id: '123456789' }, fileMode = 0o600) =>
  put(inTarget('bots.json'), JSON.stringify({ _config: config, ...bots }, null, 2), fileMode)
export const oneBot = (extra: Bot = {}) => writeBots({ 'test-one': { token: TOKEN, label: 'One', project, ...extra } })
export const trust = (...paths: string[]) =>
  put(join(home, '.claude.json'),
    JSON.stringify({ projects: Object.fromEntries(paths.map(p => [p, { hasTrustDialogAccepted: true }])) }))
export const REMEMBER = 'remember@claude-plugins-official'
export const installedPlugin = (...entries: Array<[version: string, lastUpdated: string]>) => {
  const list = entries.map(([version, lastUpdated]) => {
    const installPath = sibling(`plugin-${version}`)
    put(join(installPath, '.claude-plugin', 'plugin.json'), JSON.stringify({ version }))
    return { installPath, lastUpdated }
  })
  put(join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'discord-sentinel@discord-sentinel': list, [REMEMBER]: [{ installPath: sibling('p-remember'), lastUpdated: '2026-12-01T00:00:00Z' }] } }))
}
/** installed_plugins.json with these ids besides the plugin itself (none: just that one). */
export const installedIds = (...ids: string[]) => {
  const file = join(home, '.claude', 'plugins', 'installed_plugins.json')
  const plugins: Record<string, unknown> = {
    'discord-sentinel@discord-sentinel': [{ installPath: sibling('plugin-2.0.0'), lastUpdated: '2026-12-01T00:00:00Z' }],
  }
  for (const id of ids) plugins[id] = [{ installPath: sibling(`p-${id}`), lastUpdated: '2026-12-01T00:00:00Z' }]
  put(file, JSON.stringify({ plugins }))
}
/** A screen whose -ls lists exactly these session names. */
export const screens = (...names: string[]) => {
  const rows = names.map((n, i) => `\\t${1000 + i}.${n}\\t(Detached)\\n`).join('')
  fake('screen', names.length
    ? `printf 'There are screens on:\\n${rows}${names.length} Sockets in /tmp/x.\\n'`
    : `echo 'No Sockets found in /tmp/x.'; exit 1`)
}

export function doctor(args: string[] = [], opts: { env?: Record<string, string>; script?: string; path?: string; direct?: boolean } = {}) {
  // One test runs it directly, for the shebang and the mode.
  const script = opts.script ?? inTarget('doctor')
  const r = Bun.spawnSync([...(opts.direct ? [] : ['/bin/bash']), script, ...args], {
    env: {
      PATH: `${fakes}:${opts.path ?? process.env.PATH ?? ''}`,
      HOME: home,
      SENTINEL_SKIP_SERVICE: '1',
      ...opts.env,
    },
    cwd: outer,
    timeout: 15_000,
  })
  const stdout = r.stdout.toString()
  const stderr = r.stderr.toString()
  // Nothing may call claude or reach the service, and no secret may be printed.
  expect(existsSync(sibling('tripped.log'))).toBe(false)
  for (const secret of [TOKEN, SHAPED]) expect(stdout + stderr).not.toContain(secret)
  const lines = stdout.split('\n').filter(Boolean)
  const find = (level: string, id: string) => lines.filter(l => l.startsWith(`${level} ${id} — `))
  return { code: r.exitCode, stdout, stderr, lines, find }
}

/** The fresh install each doctor test looks at. Call inside describe('doctor.sh'). */
export function useDoctorInstall() {
  beforeEach(() => {
    target = sibling('install')
    home = sibling('home')
    project = sibling('projects/app')
    fakes = sibling('doctor-fakes')
    for (const d of [target, home, project, fakes, inTarget('logs'), inTarget('locks'),
      inTarget('personalities'), inTarget('run')]) mkdirSync(d, { recursive: true })
    chmodSync(inTarget('logs'), 0o700)
    copyFileSync(join(import.meta.dir, 'doctor.sh'), inTarget('doctor'))
    chmodSync(inTarget('doctor'), 0o755)
    put(inTarget('package.json'), '{"version":"2.0.0"}')
    put(inTarget('sentinel.ts'), '')
    for (const tool of ['claude', 'launchctl', 'systemctl']) {
      fake(tool, `echo "${tool} $*" >>"\${0%/*}/../tripped.log"`)
    }
    // Records arguments and stdin apart; answers with the status in the environment.
    fake('curl', `printf '%s\\n' "$*" >>"\${0%/*}/../curl.args"\ncat >>"\${0%/*}/../curl.stdin"\nprintf '%s' "\${FAKE_HTTP:-200}"\nexit "\${FAKE_CURL_EXIT:-0}"`)
    screens()
    oneBot()
    put(inTarget('personalities/test-one.md'), 'me\n')
    trust(project)
    installedPlugin(['2.0.0', '2026-12-01T00:00:00Z'])
  })
}
