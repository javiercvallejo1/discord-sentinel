// Updating the installed files from the plugin.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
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
  createSyncState,
  decideSync,
  DEFAULT_RUNTIME_FILES,
  parseRuntimeManifest,
  pickInstallPath,
  reconcileRuntimeFiles,
  removeObsoleteFiles,
  renderMessage,
  runPluginSync,
} from './sentinel.ts'
import { mode } from './test-helpers.ts'

/** A plugin tree with one small file per runtime file, and an empty deployment. */
const fakePlugin = (root: string, version: string, marker = version) => {
  for (const { src } of DEFAULT_RUNTIME_FILES) {
    mkdirSync(dirname(join(root, src)), { recursive: true })
    writeFileSync(join(root, src), `${src} ${marker}\n`)
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version, marker }))
  writeFileSync(join(root, 'sentinel', 'runtime-files.txt'),
    DEFAULT_RUNTIME_FILES.map(f => `${f.src}\t${f.dst}\t${f.mode.toString(8)}`).join('\n') + '\n')
  mkdirSync(join(root, '.claude-plugin'), { recursive: true })
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ version }))
}

// ── Plugin sync ───────────────────────────────────────────────────────────────
describe('decideSync', () => {
  test('updates to a newer version, reconciles an equal one, skips an older or unknown one', () => {
    expect(decideSync('2.0.0', '1.2.4')).toBe('update')
    expect(decideSync('1.10.0', '1.9.9')).toBe('update')
    expect(decideSync('2.0.0', '2.0.0')).toBe('reconcile')
    expect(decideSync('1.0.0', '1.2.4')).toBe('skip')
    expect(decideSync(null, '1.2.4')).toBe('skip')
    expect(decideSync('c6851c8783cf', '1.2.4')).toBe('skip')
  })

  test('updates when the deployed version cannot be read', () => {
    expect(decideSync('2.0.0', null)).toBe('update')
  })

  // semver.org precedence: each is lower than every one after it.
  test('orders pre-releases below their release, both ways', () => {
    const ordered = [
      '2.4.3', '2.5.0-1', '2.5.0-alpha', '2.5.0-alpha.1', '2.5.0-beta.1', '2.5.0-beta.2', '2.5.0-beta.10',
      '2.5.0-beta.x', '2.5.0-rc.1', '2.5.0', '2.5.1-beta.1',
    ]
    for (const [i, lower] of ordered.entries()) {
      for (const higher of ordered.slice(i + 1)) {
        expect([higher, lower, decideSync(higher, lower)]).toEqual([higher, lower, 'update'])
        expect([lower, higher, decideSync(lower, higher)]).toEqual([lower, higher, 'skip'])
      }
    }
  })

  test('reconciles equal pre-releases and ignores build metadata', () => {
    expect(decideSync('2.5.0-beta.1', '2.5.0-beta.1')).toBe('reconcile')
    expect(decideSync('2.5.0-beta.1+b2', '2.5.0-beta.1+b1')).toBe('reconcile')
    expect(decideSync('2.5.0+b2', '2.5.0')).toBe('reconcile')
  })
})

describe('pickInstallPath', () => {
  const file = (entries: object[], key = 'discord-sentinel@discord-sentinel') =>
    JSON.stringify({ version: 2, plugins: { [key]: entries } })

  test('takes the entry updated last', () => {
    expect(pickInstallPath(file([
      { installPath: '/new', lastUpdated: '2026-11-30T10:00:00.000Z' },
      { installPath: '/old', lastUpdated: '2026-01-01T10:00:00.000Z' },
    ]))).toBe('/new')
    expect(pickInstallPath(file([{ installPath: '/only' }], 'a@b'), 'a@b')).toBe('/only')
  })

  test('is null when there is nothing usable', () => {
    for (const bad of ['{}', 'not json', 'null', file([]), file([{ lastUpdated: 'x' }]), '{"plugins":{"discord-sentinel@discord-sentinel":{}}}']) {
      expect(pickInstallPath(bad)).toBeNull()
    }
  })
})

describe('parseRuntimeManifest', () => {
  const contract = DEFAULT_RUNTIME_FILES.map(f => `${f.src}\t${f.dst}\t${f.mode.toString(8)}`).join('\n') + '\n'

  test('reads the contract entries', () => {
    const files = parseRuntimeManifest(contract)
    expect(files).toHaveLength(12)
    expect(files).toEqual(DEFAULT_RUNTIME_FILES)
    expect(files.map(f => f.mode)).toEqual([0o644, 0o644, 0o644, 0o644, 0o644, 0o755, 0o755, 0o755, 0o755, 0o755, 0o755, 0o755])
    expect(files.at(-1)).toEqual({ src: 'scripts/note.sh', dst: 'note', mode: 0o755 })
  })

  test('agrees with the manifest the plugin ships', () => {
    expect(parseRuntimeManifest(readFileSync(join(import.meta.dir, 'runtime-files.txt'), 'utf8'))).toEqual(DEFAULT_RUNTIME_FILES)
  })

  test('ignores comments anywhere on a line, blank lines and repeated tabs, as the installer does', () => {
    expect(parseRuntimeManifest('# header\n\n  \t\na/b\t\tb\t755# trailing\n')).toEqual([{ src: 'a/b', dst: 'b', mode: 0o755 }])
  })

  test('refuses paths that leave the plugin or clobber the owner\'s data, and bad modes', () => {
    for (const line of [
      '../x\ty\t644', '/etc/x\ty\t644', 'a/../x\ty\t644', 'a/..\ty\t644', 'x\ta/y\t644', 'x\t..\t644', 'x\t.\t644',
      ...['bots.json', 'locks', 'logs', 'personalities', 'run'].map(dst => `x\t${dst}\t644`),
      'x\ty\t64', 'x\ty\t0644', 'x\ty\t888', 'x\ty', 'x\ty\t644\textra', 'x y 644',
    ]) {
      expect(() => parseRuntimeManifest(line)).toThrow()
    }
  })
})

describe('reconcileRuntimeFiles', () => {
  let source: string
  let dest: string
  beforeEach(() => {
    source = mkdtempSync(join(tmpdir(), 'sentinel-src-'))
    dest = mkdtempSync(join(tmpdir(), 'sentinel-dst-'))
    fakePlugin(source, '2.0.0')
  })
  afterEach(() => { for (const d of [source, dest]) rmSync(d, { recursive: true, force: true }) })

  // Review Focus 3 — a 1.2.x daemon copied only its eight files
  test('completes an upgrade made by a daemon that copied only some files', () => {
    for (const name of ['sentinel.ts', 'package.json']) {
      copyFileSync(join(source, name === 'sentinel.ts' ? 'sentinel/sentinel.ts' : name), join(dest, name))
    }
    const r = reconcileRuntimeFiles(source, dest, DEFAULT_RUNTIME_FILES, { skip: ['sentinel.ts'] })
    expect(r.copied).toEqual(expect.arrayContaining(['bot-hook.sh', 'doctor', 'runtime-files.txt', 'bun.lock']))
    expect(r.copied).not.toContain('package.json')
    expect(mode(join(dest, 'bot-hook.sh'))).toBe(0o755)
    expect(mode(join(dest, 'bun.lock'))).toBe(0o644)
    expect(r.depsChanged).toBe(true)
    expect(reconcileRuntimeFiles(source, dest, DEFAULT_RUNTIME_FILES, { skip: ['sentinel.ts'] })).toEqual({ copied: [], depsChanged: false })
  })

  test('replaces a file that differs, restores a lost mode, and leaves skipped files alone', () => {
    reconcileRuntimeFiles(source, dest, DEFAULT_RUNTIME_FILES)
    writeFileSync(join(dest, 'doctor'), 'stale')
    writeFileSync(join(dest, 'sentinel.ts'), 'running')
    chmodSync(join(dest, 'add-bot'), 0o600)
    const r = reconcileRuntimeFiles(source, dest, DEFAULT_RUNTIME_FILES, { skip: ['sentinel.ts'] })
    expect(r).toEqual({ copied: ['doctor'], depsChanged: false })
    expect(mode(join(dest, 'add-bot'))).toBe(0o755)
    expect(readFileSync(join(dest, 'sentinel.ts'), 'utf8')).toBe('running')
    expect(readdirSync(dest).sort()).toEqual(DEFAULT_RUNTIME_FILES.map(f => f.dst).sort())  // no temp files
  })

  test('writes nothing when a listed source file is missing', () => {
    rmSync(join(source, 'scripts', 'doctor.sh'))
    expect(() => reconcileRuntimeFiles(source, dest, DEFAULT_RUNTIME_FILES)).toThrow('scripts/doctor.sh')
    expect(readdirSync(dest)).toEqual([])
  })
})

describe('removeObsoleteFiles', () => {
  test('removes what earlier versions deployed, and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-obsolete-'))
    for (const name of ['sentinel-lock.sh', 'session-start-hook.sh', 'bots.json']) writeFileSync(join(dir, name), 'x')
    removeObsoleteFiles(dir)
    removeObsoleteFiles(dir)
    expect(readdirSync(dir)).toEqual(['bots.json'])
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('runPluginSync', () => {
  let root: string
  let source: string
  let dest: string
  let installs: number
  let installError: Error | null
  let seenAtInstall: { pkg: string; code: string }
  let sent: string[]
  let restarts: number
  let waking: boolean
  let hold: boolean
  let installed: string[]
  let reinstallError: Error | null
  let onNotify: () => void
  let checks: Array<{ staged: string; code: string; doctor: string }>
  let checkError: Error | null
  let now: number
  let state: ReturnType<typeof createSyncState>

  const read = (name: string) => { try { return readFileSync(join(dest, name), 'utf8') } catch { return '' } }
  const publish = (path: string) => writeFileSync(join(root, 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'discord-sentinel@discord-sentinel': [{ installPath: path }] } }))
  const sync = () => runPluginSync({
    destDir: dest, pluginsDir: root, state, now: () => now,
    install: async cwd => {
      installs++
      expect(cwd).toBe(dest)
      seenAtInstall = { pkg: read('package.json'), code: read('sentinel.ts') }
      installed.push(read('package.json'))
      if (installError) throw installError
      if (reinstallError && installs > 1) throw reinstallError
    },
    notify: async message => { sent.push(message); onNotify() },
    restart: () => { restarts++ },
    wakingBot: () => waking ? 'test-waking' : undefined,
    holdRestart: hold,
    selfCheck: async (cwd, file) => {
      expect(cwd).toBe(dest)
      checks.push({ staged: readFileSync(file, 'utf8'), code: read('sentinel.ts'), doctor: read('doctor') })
      expect(file).toBe(join(dest, 'sentinel.next.ts'))
      if (checkError) throw checkError
    },
  })
  /** After the service manager restarts the daemon, the sync has nothing left to do. */
  const expectSettled = async () => {
    const before = [installs, restarts]
    state = createSyncState()
    await sync()
    expect([installs, restarts]).toEqual(before)
  }
  /** Deploy a version as the installer would. */
  const deploy = (version: string, marker = version) => {
    const tree = join(root, `deployed-${marker}`)
    fakePlugin(tree, version, marker)
    reconcileRuntimeFiles(tree, dest, DEFAULT_RUNTIME_FILES)
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sentinel-plugins-'))
    source = join(root, 'source')
    dest = join(root, 'dest')
    mkdirSync(dest)
    publish(source)
    installs = 0; installError = null; sent = []; restarts = 0; waking = false; hold = false; installed = []; reinstallError = null; onNotify = () => {}; checks = []; checkError = null; now = Date.parse('2026-12-01T00:00:00Z')
    state = createSyncState()
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  test('updates: installs the new dependencies before copying the code, then restarts', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    await sync()
    expect(installs).toBe(1)
    expect(seenAtInstall.pkg).toContain('2.0.0')
    expect(seenAtInstall.code).toContain('1.2.4')
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect(read('doctor')).toContain('2.0.0')
    expect(read('.synced-version')).toBe('2.0.0\n')
    expect(sent).toEqual([renderMessage('sync_done', { version: '2.0.0' })])
    expect(restarts).toBe(1)
    await sync()  // nothing more until the process has restarted
    expect(installs).toBe(1)
    await expectSettled()
  })

  // 2.3 is the first version whose manifest grows.
  test('deploys a file that is new in the source\'s manifest', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    writeFileSync(join(source, 'scripts', 'test-extra.sh'), 'extra 2.0.0\n')
    appendFileSync(join(source, 'sentinel', 'runtime-files.txt'), 'scripts/test-extra.sh\ttest-extra\t755\n')
    expect(existsSync(join(dest, 'test-extra'))).toBe(false)
    await sync()
    expect(read('test-extra')).toBe('extra 2.0.0\n')
    expect(statSync(join(dest, 'test-extra')).mode & 0o777).toBe(0o755)
    expect(read('runtime-files.txt')).toContain('test-extra')
    expect(restarts).toBe(1)
  })

  test('checks the new daemon beside the old one before anything replaces it', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    await sync()
    expect(checks).toHaveLength(1)
    expect(checks[0].staged).toContain('2.0.0')
    expect(checks[0].code).toContain('1.2.4')
    expect(checks[0].doctor).toContain('1.2.4')
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect(existsSync(join(dest, 'sentinel.next.ts'))).toBe(false)
  })

  test('keeps the old version when the new daemon fails its self-check, and waits an hour', async () => {
    deploy('1.2.4')
    rmSync(join(dest, 'bun.lock'))
    const before = read('package.json')
    fakePlugin(source, '2.0.0')
    checkError = new Error('SyntaxError')
    await sync()
    expect(read('package.json')).toBe(before)
    expect(existsSync(join(dest, 'bun.lock'))).toBe(false)
    expect(read('sentinel.ts')).toContain('1.2.4')
    expect(read('doctor')).toContain('1.2.4')
    expect(existsSync(join(dest, 'sentinel.next.ts'))).toBe(false)
    expect(existsSync(join(dest, '.update-pending'))).toBe(false)
    expect(sent).toEqual([renderMessage('sync_failed', { version: '2.0.0' })])
    expect(restarts).toBe(0)
    now += 59 * 60_000
    await sync()
    expect(checks).toHaveLength(1)
    now += 60_000
    checkError = null
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect(restarts).toBe(1)
  })

  test('keeps an interrupted update pending when its self-check fails', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    copyFileSync(join(source, 'package.json'), join(dest, 'package.json'))
    writeFileSync(join(dest, '.update-pending'), '2.0.0\n')
    checkError = new Error('SyntaxError')
    await sync()
    expect(existsSync(join(dest, '.update-pending'))).toBe(true)
    now += 60 * 60_000
    checkError = null
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.0')
  })

  const done = () => renderMessage('sync_done', { version: '2.0.0' })
  const logged = (text: string) => {
    const logs = join(process.env.SENTINEL_DIR!, 'logs')
    return readdirSync(logs).map(f => readFileSync(join(logs, f), 'utf8')).join('').split(text).length - 1
  }

  test('announces and asks for the restart only once no bot is waking, naming the bot it waits for', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    const line = 'restart waiting for test-waking to finish waking'
    const before = logged(line)
    waking = true
    await sync()
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect([restarts, sent.length]).toEqual([0, 0])
    expect(logged(line) - before).toBe(1)
    waking = false
    await sync()
    await sync()
    expect([installs, restarts]).toEqual([1, 1])
    expect(sent).toEqual([done()])
  })

  test('does not restart over a DM that arrives while the restart is announced', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    onNotify = () => { waking = true }
    await sync()
    expect(restarts).toBe(0)
    onNotify = () => {}
    waking = false
    await sync()
    expect(restarts).toBe(1)
    expect(sent).toEqual([done()])  // announced once
  })

  // At start-up the owner and the bots are not loaded yet.
  test('holds the restart and its announcement when asked to', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    hold = true
    await sync()
    expect([restarts, sent.length]).toEqual([0, 0])
    hold = false
    await sync()
    expect(restarts).toBe(1)
    expect(sent).toEqual([done()])
  })

  test('reinstalls the old dependencies after a failed self-check', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    checkError = new Error('SyntaxError')
    await sync()
    expect(installed).toHaveLength(2)
    expect(installed[0]).toContain('2.0.0')
    expect(installed[1]).toContain('1.2.4')
    expect(sent).toEqual([renderMessage('sync_failed', { version: '2.0.0' })])
  })

  test('still reports a failed update when the reinstall fails too, and logs it', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    checkError = new Error('SyntaxError')
    reinstallError = new Error('offline-again')
    await sync()
    expect(sent).toEqual([renderMessage('sync_failed', { version: '2.0.0' })])
    expect(logged('offline-again')).toBeGreaterThan(0)
    expect(read('package.json')).toContain('1.2.4')
  })

  test('restores the old files when the install fails, and waits an hour before trying that version again', async () => {
    deploy('1.2.4')
    rmSync(join(dest, 'bun.lock'))
    const before = read('package.json')
    fakePlugin(source, '2.0.0')
    installError = new Error('offline')
    await sync()
    expect(read('package.json')).toBe(before)
    expect(existsSync(join(dest, 'bun.lock'))).toBe(false)
    expect(read('sentinel.ts')).toContain('1.2.4')
    expect(read('doctor')).toContain('1.2.4')
    expect(sent).toEqual([renderMessage('sync_failed', { version: '2.0.0' })])
    expect(restarts).toBe(0)
    now += 59 * 60_000
    await sync()
    expect(installs).toBe(1)
    now += 60_000
    installError = null
    await sync()
    expect(installs).toBe(2)
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect(restarts).toBe(1)
  })

  test('tries a newer version at once, whatever happened to the last one', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    installError = new Error('offline')
    await sync()
    fakePlugin(source, '2.0.1')
    installError = null
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.1')
  })

  // package.json already names the new version once dependencies are in, so an
  // interrupted update must not look like a finished one.
  test('finishes an update that was interrupted after the dependencies', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    copyFileSync(join(source, 'package.json'), join(dest, 'package.json'))
    writeFileSync(join(dest, '.update-pending'), '2.0.0\n')
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect(existsSync(join(dest, '.update-pending'))).toBe(false)
    expect([installs, restarts]).toEqual([1, 1])
    await expectSettled()
  })

  test('keeps an interrupted update pending when resuming it fails', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    copyFileSync(join(source, 'package.json'), join(dest, 'package.json'))
    writeFileSync(join(dest, '.update-pending'), '2.0.0\n')
    installError = new Error('offline')
    await sync()
    expect(existsSync(join(dest, '.update-pending'))).toBe(true)
    now += 60 * 60_000
    installError = null
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect(restarts).toBe(1)
  })

  test('does not start a second sync while an install is running', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    await Promise.all([sync(), sync()])
    expect([installs, restarts]).toEqual([1, 1])
  })

  // The deployed version would never catch up: an update on every restart.
  test('skips a source whose package.json does not carry the plugin version', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    writeFileSync(join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '2.0.1' }))
    await sync()
    expect(read('sentinel.ts')).toContain('1.2.4')
    expect([installs, restarts]).toEqual([0, 0])
  })

  test('reconciles companion files of the same version without touching the running code', async () => {
    deploy('2.0.0')
    fakePlugin(source, '2.0.0')
    writeFileSync(join(dest, 'sentinel.ts'), 'running')
    rmSync(join(dest, 'bot-hook.sh'))
    await sync()
    expect(read('bot-hook.sh')).toContain('2.0.0')
    expect(read('sentinel.ts')).toBe('running')
    expect([installs, restarts, sent.length]).toEqual([0, 0, 0])
  })

  test('installs and restarts when reconciling changed the dependencies', async () => {
    deploy('2.0.0')
    fakePlugin(source, '2.0.0')
    rmSync(join(dest, 'bun.lock'))
    await sync()
    expect([installs, restarts]).toEqual([1, 1])
    expect(read('bun.lock')).toContain('2.0.0')
    expect(existsSync(join(dest, '.update-pending'))).toBe(false)
    await expectSettled()
  })

  test('keeps the companions and retries the dependencies later when that install fails', async () => {
    deploy('2.0.0')
    fakePlugin(source, '2.0.0')
    rmSync(join(dest, 'bun.lock'))
    rmSync(join(dest, 'bot-hook.sh'))
    installError = new Error('offline')
    await sync()
    expect(read('bot-hook.sh')).toContain('2.0.0')
    expect(existsSync(join(dest, 'bun.lock'))).toBe(false)  // still missing, so still to be done
    expect(sent).toEqual([renderMessage('reconcile_failed', {})])
    await sync()
    expect(installs).toBe(1)  // not before the hour is up
    now += 60 * 60_000
    installError = null
    await sync()
    expect([installs, restarts]).toEqual([2, 1])
    await expectSettled()
  })

  test('leaves a deployment newer than the source alone', async () => {
    deploy('2.0.0')
    fakePlugin(source, '1.2.4')
    await sync()
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect([installs, restarts]).toEqual([0, 0])
    expect([...state.loggedSkips]).toEqual(['1.2.4'])
  })

  test('replaces a deployed pre-release with its release', async () => {
    deploy('2.5.0-beta.1')
    fakePlugin(source, '2.5.0')
    await sync()
    expect(JSON.parse(read('package.json')).version).toBe('2.5.0')
    expect(read('sentinel.ts')).toBe('sentinel/sentinel.ts 2.5.0\n')
    expect(restarts).toBe(1)
  })

  test('skips a pre-release of the release that is deployed', async () => {
    deploy('2.5.0')
    fakePlugin(source, '2.5.0-beta.2')
    await sync()
    expect(read('sentinel.ts')).toBe('sentinel/sentinel.ts 2.5.0\n')
    expect([installs, restarts]).toEqual([0, 0])
  })

  test('copies nothing from a source whose manifest is unsafe or does not deploy the daemon', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    for (const manifest of ['../x\ty\t644\n', 'package.json\tpackage.json\t644\n']) {
      writeFileSync(join(source, 'sentinel', 'runtime-files.txt'), manifest)
      now += 60 * 60_000
      await sync()
    }
    expect(read('package.json')).toContain('1.2.4')
    expect([installs, restarts]).toEqual([0, 0])
  })

  test('uses the built-in file list, as far as the source has it, when there is no manifest', async () => {
    deploy('1.2.4')
    fakePlugin(source, '2.0.0')
    rmSync(join(source, 'sentinel', 'runtime-files.txt'))
    await sync()
    expect(read('sentinel.ts')).toContain('2.0.0')
    expect(read('doctor')).toContain('2.0.0')
    expect(read('runtime-files.txt')).not.toContain('2.0.0')
    expect(restarts).toBe(1)
    await expectSettled()
  })

  test('falls back to the highest version in the plugin cache', async () => {
    deploy('1.2.4')
    const cache = join(root, 'cache', 'discord-sentinel', 'discord-sentinel')
    fakePlugin(join(cache, 'zzz'), '2.0.0')
    fakePlugin(join(cache, 'aaa'), '2.1.0')
    publish(join(root, 'gone'))
    await sync()
    expect(read('sentinel.ts')).toContain('2.1.0')
  })

  test('takes the release over its pre-releases in the plugin cache, whatever their age', async () => {
    deploy('1.2.4')
    const cache = join(root, 'cache', 'discord-sentinel', 'discord-sentinel')
    for (const [age, version] of ['2.5.0', '2.5.0-beta.10', '2.5.0-beta.2'].entries()) {
      fakePlugin(join(cache, version), version)
      const at = new Date(Date.parse('2026-12-01T00:00:00Z') + age * 1000)  // the release is the oldest
      utimesSync(join(cache, version), at, at)
    }
    publish(join(root, 'gone'))
    await sync()
    expect(read('sentinel.ts')).toBe('sentinel/sentinel.ts 2.5.0\n')
  })

  test('does nothing when there is no plugin source at all', async () => {
    rmSync(join(root, 'installed_plugins.json'))
    await sync()
    expect(readdirSync(dest)).toEqual([])
  })
})
