// Updating and repairing the daemon's files from the installed plugin.

import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  statSync,
  copyFileSync,
  chmodSync,
  rmSync,
  renameSync,
} from 'fs'
import { execFile } from 'child_process'
import { join } from 'path'
import { log } from './log.ts'
import { renderMessage } from './messages.ts'
import { mtimeOf, writePrivateFile } from './paths.ts'

// ── Auto-sync from the installed plugin ────────────────────────────────────────
// Updating the plugin changes Claude Code's copy of it, not the files this daemon
// and its session hooks run from. At boot and every 60s the daemon compares the
// two by version:
//   newer    update: dependencies, a self-check of the new daemon, then the
//            files, sentinel.ts last; exit
//   equal    reconcile: restore companion files that are missing or differ
//   older    skip: a stale snapshot must not downgrade us
// launchd/systemd's KeepAlive restarts the daemon after an exit.

export const PLUGIN_SYNC_INTERVAL_MS = 60_000
const SYNC_RETRY_AFTER_MS = 60 * 60_000  // After a failure, for the same version
const INSTALL_TIMEOUT_MS = 120_000
const SELFCHECK_TIMEOUT_MS = 60_000
const STAGED_DAEMON = 'sentinel.next.ts'  // The new daemon, until it has passed its check
export const PLUGIN_KEY = 'discord-sentinel@discord-sentinel'
const DEPENDENCY_FILES = ['package.json', 'bun.lock']  // Deployed names
const OBSOLETE_FILES = ['sentinel-lock.sh', 'session-start-hook.sh']
const RESERVED_NAMES = ['.', '..', 'bots.json', 'locks', 'logs', 'personalities', 'run']

export interface RuntimeFile {
  src: string  // Relative to the plugin root
  dst: string  // File name in the sentinel directory
  mode: number
}

/** For a source without sentinel/runtime-files.txt. */
export const DEFAULT_RUNTIME_FILES: RuntimeFile[] = [
  { src: 'sentinel/sentinel.ts',        dst: 'sentinel.ts',        mode: 0o644 },
  { src: 'sentinel/runtime-files.txt',  dst: 'runtime-files.txt',  mode: 0o644 },
  { src: 'package.json',                dst: 'package.json',       mode: 0o644 },
  { src: 'bun.lock',                    dst: 'bun.lock',           mode: 0o644 },
  { src: 'scripts/bot-hook.sh',         dst: 'bot-hook.sh',        mode: 0o755 },
  { src: 'scripts/discord-approve.sh',  dst: 'discord-approve.sh', mode: 0o755 },
  { src: 'scripts/add-bot.sh',          dst: 'add-bot',            mode: 0o755 },
  { src: 'scripts/remove-bot.sh',       dst: 'remove-bot',         mode: 0o755 },
  { src: 'scripts/uninstall-daemon.sh', dst: 'uninstall',          mode: 0o755 },
  { src: 'scripts/doctor.sh',           dst: 'doctor',             mode: 0o755 },
  { src: 'scripts/note.sh',             dst: 'note',               mode: 0o755 },
]

/**
 * Parse runtime-files.txt: source<TAB>deployed name<TAB>octal mode, "#" starts a
 * comment. Throws on any line install-daemon.sh would refuse.
 */
export function parseRuntimeManifest(text: string): RuntimeFile[] {
  const files: RuntimeFile[] = []
  for (const raw of text.split('\n')) {
    const line = raw.split('#')[0]
    if (!line.trim()) continue
    const fields = line.replace(/^\t+|\t+$/g, '').split(/\t+/)
    const [src, dst, mode] = fields
    if (
      fields.length !== 3 || !/^[0-7]{3}$/.test(mode) ||
      src.startsWith('/') || src.split('/').includes('..') ||
      dst.includes('/') || RESERVED_NAMES.includes(dst)
    ) throw new Error(`bad line in runtime-files.txt: ${JSON.stringify(raw)}`)
    files.push({ src, dst, mode: parseInt(mode, 8) })
  }
  return files
}

/** Where Claude Code says the plugin is installed, from installed_plugins.json. */
export function pickInstallPath(installedPluginsJson: string, key = PLUGIN_KEY): string | null {
  try {
    const entries: any[] = JSON.parse(installedPluginsJson).plugins[key]
    const updated = (e: any) => Date.parse(e.lastUpdated) || 0
    const usable = entries.filter(e => typeof e?.installPath === 'string' && e.installPath)
    return usable.sort((a, b) => updated(b) - updated(a))[0]?.installPath ?? null
  } catch {
    return null
  }
}

export type Semver = { core: number[]; pre: string[] }

/**
 * Parse a SemVer string; build metadata (+x) is ignored. Returns null when the
 * string isn't parseable (e.g. a commit hash).
 */
export function parseSemver(v: string | null): Semver | null {
  if (!v) return null
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split('.') ?? [] }
}

/** semver.org precedence. */
export function semverCompare(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i]
  }
  // A release is above its pre-releases.
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === y) continue
    const xNumber = /^\d+$/.test(x), yNumber = /^\d+$/.test(y)
    if (xNumber && yNumber) return Number(x) - Number(y)
    if (xNumber !== yNumber) return xNumber ? -1 : 1  // Numbers are below text
    return x < y ? -1 : 1
  }
  return a.pre.length - b.pre.length
}

export function decideSync(sourceVersion: string | null, deployedVersion: string | null): 'update' | 'reconcile' | 'skip' {
  const source = parseSemver(sourceVersion)
  if (!source) return 'skip'
  const deployed = parseSemver(deployedVersion)
  if (!deployed) return 'update'  // Nothing readable is deployed: repair it
  const order = semverCompare(source, deployed)
  return order > 0 ? 'update' : order === 0 ? 'reconcile' : 'skip'
}

/** The "version" of a package.json or plugin.json; null when it cannot be read. */
export function readVersion(path: string): string | null {
  try {
    const version = JSON.parse(readFileSync(path, 'utf8')).version
    return typeof version === 'string' ? version : null
  } catch {
    return null
  }
}

const pluginManifest = (root: string) => join(root, '.claude-plugin', 'plugin.json')

/**
 * The directory in the plugin cache with the highest version, the newest among
 * equals. The cache can keep older snapshots beside the current one, and their
 * mtimes move on benign refreshes, so mtime alone would downgrade us.
 */
function findCachedPlugin(cacheDir: string): string | null {
  let best: { path: string; semver: Semver; mtimeMs: number } | null = null
  let names: string[]
  try { names = readdirSync(cacheDir) } catch { return null }
  for (const name of names) {
    const path = join(cacheDir, name)
    const semver = parseSemver(readVersion(pluginManifest(path)))
    const mtimeMs = mtimeOf(path)
    if (!semver || mtimeMs === undefined) continue
    const order = best ? semverCompare(semver, best.semver) : 1
    if (order > 0 || (order === 0 && mtimeMs > best!.mtimeMs)) best = { path, semver, mtimeMs }
  }
  return best?.path ?? null
}

/** The plugin to sync from: the installed one, else the best one in the cache. */
function findSyncSource(pluginsDir: string): string | null {
  let installed: string | null = null
  try { installed = pickInstallPath(readFileSync(join(pluginsDir, 'installed_plugins.json'), 'utf8')) } catch {}
  if (installed && existsSync(pluginManifest(installed))) return installed
  return findCachedPlugin(join(pluginsDir, 'cache', 'discord-sentinel', 'discord-sentinel'))
}

/** What a source deploys. Its own manifest must be complete. */
function runtimeFilesOf(sourceRoot: string): RuntimeFile[] {
  const manifest = join(sourceRoot, 'sentinel', 'runtime-files.txt')
  if (existsSync(manifest)) return parseRuntimeManifest(readFileSync(manifest, 'utf8'))
  return DEFAULT_RUNTIME_FILES.filter(f => existsSync(join(sourceRoot, f.src)))
}

function differs(from: string, to: string): boolean {
  const wanted = readFileSync(from)
  try { return !wanted.equals(readFileSync(to)) } catch { return true }
}

/**
 * Copy the files that are missing from destDir or differ, and fix their modes.
 * Writes nothing if any source file is missing. Each file is replaced in one
 * step, since sessions may be running the hooks meanwhile.
 */
export function reconcileRuntimeFiles(
  sourceRoot: string,
  destDir: string,
  files: RuntimeFile[],
  opts: { skip?: string[] } = {},
): { copied: string[]; depsChanged: boolean } {
  for (const f of files) {
    if (!existsSync(join(sourceRoot, f.src))) throw new Error(`${f.src} is missing from ${sourceRoot}`)
  }
  const copied: string[] = []
  for (const f of files) {
    if (opts.skip?.includes(f.dst)) continue
    const from = join(sourceRoot, f.src)
    const to = join(destDir, f.dst)
    if (differs(from, to)) {
      const temp = `${to}.tmp-${process.pid}`
      copyFileSync(from, temp)
      chmodSync(temp, f.mode)
      renameSync(temp, to)
      copied.push(f.dst)
    } else if ((statSync(to).mode & 0o777) !== f.mode) {
      chmodSync(to, f.mode)
    }
  }
  return { copied, depsChanged: copied.some(name => DEPENDENCY_FILES.includes(name)) }
}

export function removeObsoleteFiles(destDir: string) {
  for (const name of OBSOLETE_FILES) {
    try { rmSync(join(destDir, name), { force: true }) } catch {}
  }
}

/** What the sync remembers between checks. */
export interface SyncState {
  busy: boolean
  restarting: boolean  // A restart is due
  restarted: boolean  // ...and has been asked for
  postponed: boolean  // The wait for it has been logged
  notice?: string  // To send when the restart happens
  failedAt: Map<string, number>  // Source version → time of its last failure
  loggedSkips: Set<string>
}

export function createSyncState(): SyncState {
  return { busy: false, restarting: false, restarted: false, postponed: false, failedAt: new Map(), loggedSkips: new Set() }
}

export interface SyncOptions {
  destDir: string
  pluginsDir: string  // ~/.claude/plugins
  state: SyncState
  now: () => number
  install: (cwd: string) => Promise<void>
  notify: (message: string) => Promise<void>
  selfCheck: (cwd: string, file: string) => Promise<void>  // Rejects if the daemon in `file` cannot start
  wakingBot: () => string | undefined  // A bot a restart would cost a DM, if any
  holdRestart?: boolean  // Leave a due restart for a later check
  force?: boolean  // The owner asked: do not wait out an earlier failure of this version
  restart: () => void
}

/**
 * Copy the source's package.json and bun.lock and install them. Returns the way
 * to give the new version up, which puts both files back, or null if the install
 * failed and it already has been. `failure` is the message that then goes out.
 *
 * .update-pending marks the work as unfinished. Once package.json names the new
 * version, only the marker shows that an interrupted sync still has files to
 * copy, so the caller removes it after the last one.
 */
async function installSourceDependencies(
  o: SyncOptions,
  source: string,
  files: RuntimeFile[],
  version: string,
  failure: 'sync_failed' | 'reconcile_failed',
): Promise<((reason: string, reinstall?: boolean) => Promise<void>) | null> {
  const marker = join(o.destDir, '.update-pending')
  const resuming = existsSync(marker)
  const deps = files.filter(f => DEPENDENCY_FILES.includes(f.dst))
  const previous = deps.map(f => {
    const path = join(o.destDir, f.dst)
    try { return { path, content: readFileSync(path) } } catch { return { path, content: null } }
  })

  const giveUp = async (reason: string, reinstall = false) => {
    log(`Auto-sync: v${version} not installed: ${reason}`)
    o.state.failedAt.set(version, o.now())
    for (const { path, content } of previous) {
      if (content) writeFileSync(path, content)
      else rmSync(path, { force: true })
    }
    // When resuming, the files restored above are already the new ones.
    if (!resuming) rmSync(marker, { force: true })
    // node_modules has to match the daemon that keeps running.
    if (reinstall) {
      try {
        await o.install(o.destDir)
      } catch (err: any) {
        log(`Auto-sync: reinstalling the previous dependencies failed: ${err.message}`)
      }
    }
    await o.notify(renderMessage(failure, { version }))
  }

  writeFileSync(marker, `${version}\n`, { mode: 0o600 })
  try {
    reconcileRuntimeFiles(source, o.destDir, deps)
    await o.install(o.destDir)
    return giveUp
  } catch (err: any) {
    await giveUp(`installing dependencies failed: ${err.message}`)
    return null
  }
}

/**
 * Announce and ask for the restart that is due, unless a bot is in the middle of
 * waking: then a later check does it.
 */
async function restartWhenQuiet(o: SyncOptions) {
  if (o.state.restarted || o.holdRestart) return
  const postpone = (bot: string) => {
    if (!o.state.postponed) log(`Auto-sync: restart waiting for ${bot} to finish waking`)
    o.state.postponed = true
  }
  const waking = o.wakingBot()
  if (waking) return postpone(waking)

  o.state.restarted = true
  const { notice } = o.state
  if (notice) {
    o.state.notice = undefined
    await o.notify(notice).catch(err => log(`Auto-sync: notification failed: ${err.message}`))
    const arrived = o.wakingBot()  // A DM may have come in meanwhile
    if (arrived) {
      o.state.restarted = false
      return postpone(arrived)
    }
  }
  o.restart()
}

async function syncOnce(o: SyncOptions, source: string, version: string) {
  const marker = join(o.destDir, '.update-pending')
  let action = decideSync(version, readVersion(join(o.destDir, 'package.json')))
  if (action === 'reconcile' && existsSync(marker)) action = 'update'

  const skip = (why: string) => {
    if (!o.state.loggedSkips.has(version)) log(`Auto-sync skipped: ${why}`)
    o.state.loggedSkips.add(version)
  }
  if (action === 'skip') return skip(`plugin v${version} is older than the deployed version`)

  const files = runtimeFilesOf(source)
  const packaged = files.find(f => f.dst === 'package.json')
  if (packaged && readVersion(join(source, packaged.src)) !== version) {
    return skip(`plugin v${version} has a package.json with another version`)
  }
  const restart = async () => {
    rmSync(marker, { force: true })
    o.state.restarting = true
    await restartWhenQuiet(o)
  }

  if (action === 'reconcile') {
    const { copied } = reconcileRuntimeFiles(source, o.destDir, files, { skip: ['sentinel.ts', ...DEPENDENCY_FILES] })
    if (copied.length) log(`Auto-sync: restored ${copied.join(', ')} from plugin v${version}`)
    const stale = files.some(f => DEPENDENCY_FILES.includes(f.dst) && differs(join(source, f.src), join(o.destDir, f.dst)))
    if (stale && await installSourceDependencies(o, source, files, version, 'reconcile_failed')) {
      log(`Auto-sync: dependencies updated for v${version}. Restart due`)
      await restart()
    }
    return
  }

  if (!packaged || !files.some(f => f.dst === 'sentinel.ts')) {
    throw new Error('the source does not deploy sentinel.ts and package.json')
  }
  // Everything is checked before the first write.
  const missing = files.find(f => !existsSync(join(source, f.src)))
  if (missing) throw new Error(`${missing.src} is missing from ${source}`)

  log(`Plugin update detected: v${version}. Syncing from ${source}`)
  const giveUp = await installSourceDependencies(o, source, files, version, 'sync_failed')
  if (!giveUp) return

  // The new daemon has to load with the new dependencies before it replaces the
  // one that works: a service manager would restart a broken one for ever.
  const daemon = files.find(f => f.dst === 'sentinel.ts')!
  const staged = join(o.destDir, STAGED_DAEMON)
  try {
    copyFileSync(join(source, daemon.src), staged)
    chmodSync(staged, daemon.mode)
    await o.selfCheck(o.destDir, staged)
  } catch (err: any) {
    rmSync(staged, { force: true })
    return giveUp(`the new daemon failed its self-check: ${err.message}`, true)
  }
  reconcileRuntimeFiles(source, o.destDir, files, { skip: ['sentinel.ts', ...DEPENDENCY_FILES] })
  renameSync(staged, join(o.destDir, 'sentinel.ts'))
  writePrivateFile(join(o.destDir, '.synced-version'), `${version}\n`)
  log(`Auto-sync: v${version} deployed. Restart due`)
  o.state.notice = renderMessage('sync_done', { version })
  await restart()
}

/**
 * How a check ended: the update is deployed or a restart is due (`ok`), it failed
 * and the owner was told (`failed_told`) or not (`failed`), another check was at
 * work (`busy`), or there was nothing to do or the wait after a failure holds.
 */
export type SyncOutcome = 'ok' | 'failed_told' | 'failed' | 'busy' | 'nothing'

/** One sync check. Once a restart is due, all that is left is to ask for it. */
export async function runPluginSync(options: SyncOptions): Promise<SyncOutcome> {
  const o = options
  if (o.state.busy) return 'busy'
  if (o.state.restarting) { await restartWhenQuiet(o); return 'ok' }
  o.state.busy = true
  let version: string | null = null
  let told = false
  const watched: SyncOptions = { ...o, notify: message => { told = true; return o.notify(message) } }
  try {
    const source = findSyncSource(o.pluginsDir)
    version = source && readVersion(pluginManifest(source))
    if (!source || !version) return 'nothing'
    if (!o.force && o.now() - (o.state.failedAt.get(version) ?? -Infinity) < SYNC_RETRY_AFTER_MS) return 'nothing'
    o.state.failedAt.delete(version)  // Any failure from here on is this check's
    await syncOnce(watched, source, version)
    return o.state.failedAt.has(version) ? (told ? 'failed_told' : 'failed') : 'ok'
  } catch (err: any) {
    if (version) o.state.failedAt.set(version, o.now())
    log(`Auto-sync failed: ${err.message}`)
    return told ? 'failed_told' : 'failed'
  } finally {
    o.state.busy = false
  }
}

export function installDependencies(cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['install', '--frozen-lockfile'], { cwd, timeout: INSTALL_TIMEOUT_MS },
      err => err ? reject(err) : resolve())
  })
}

export function selfCheckDaemon(cwd: string, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [file, '--selfcheck'], { cwd, timeout: SELFCHECK_TIMEOUT_MS },
      err => err ? reject(err) : resolve())
  })
}
