#!/usr/bin/env bun
/**
 * Discord Sentinel — Bot pool manager with auto-spawn.
 *
 * Reads bot registry from bots.json, keeps idle bots online on Discord gateway.
 * When a user DMs an idle bot, spawns a Claude Code session in `screen` that
 * takes over the gateway. When the session ends, reclaims the gateway.
 *
 * Features:
 *   - Auto-provisions channel configs from bots.json
 *   - Spawns Claude sessions in detached `screen` on DM trigger
 *   - Lock-based session detection with PID liveness checks
 *   - Hot-reloads bots.json on file changes
 *   - Per-bot personality injection via DISCORD_BOT_NAME env var
 */

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  watch,
  readdirSync,
  statSync,
  copyFileSync,
  chmodSync,
  rmSync,
  renameSync,
  execFile,
  join,
} from './external.ts'
import { sessionMessagesProblem } from './claude/settings.ts'
import { mtimeOf } from './claude/transcript.ts'
import { notifyOwner } from './discord-api.ts'
import { forgetDmChannels, dmChannelFile } from './dm-channel.ts'
import { disconnectBot, connectAndMonitor } from './gateway.ts'
import { log, restrictLogPermissions, pruneOldLogs, DAY_MS } from './log.ts'
import { renderMessage } from './messages.ts'
import { stopLockMonitor, notifyBot } from './monitor.ts'
import {
  writePrivateFile,
  SENTINEL_DIR,
  CHANNELS_DIR,
  BOTS_FILE,
  isValidBotName,
  BOT_NAME_RE,
  createSentinelDirs,
  PLUGINS_DIR,
} from './paths.ts'
import { settleProject, parseProjects } from './projects.ts'
import {
  type BotConfig,
  type PoolConfig,
  DEFAULT_POOL,
  type BotState,
  newBotState,
  setPoolConfig,
  poolConfig,
  bots,
} from './state.ts'
import {
  publishStatus,
  setPublishStatus,
  removeStatus,
  createStatusPublisher,
  buildStatus,
  setRemoveStatus,
  STATUS_CHECK_MS,
} from './status-file.ts'
import { wakingBot } from './wake.ts'

// The daemon's public names, which the tests import from the built file.
export { resolveSentinelDir, createSentinelDirs, BOT_NAME_RE, isValidBotName, runDirFor } from './paths.ts'
export { type BotState, newBotState, markLaunched } from './state.ts'
export { redactSecrets, pruneLogs } from './log.ts'
export { MESSAGES, renderMessage, agoText } from './messages.ts'
export { type CommandRef, sendReply } from './discord-api.ts'
export { matchScreenSessions, quitScreen, listScreenIds } from './screen.ts'
export {
  type ScreenState,
  classifyScreen,
  readWhenComplete,
  captureScreen,
  dialogOpen,
} from './claude/prompts.ts'
export { NOTE_LINE, type TypeResult, noteLineTyped, type TypeIO, typeLine } from './claude/typing.ts'
export { type TickInput, type KillReason, type TickDecision, decideTick } from './tick.ts'
export { type StatusFile, buildStatus, createStatusPublisher } from './status-file.ts'
export { adoptionVerdict } from './locks.ts'
export {
  projectSessionsDir,
  hasResumableSession,
  type FreshReason,
  type ResumeMode,
  type SessionPin,
  readSessionPin,
  conversationExpired,
  type ConversationState,
  conversationState,
  resetConversation,
  type ContinueResult,
  continueConversation,
  chooseResume,
} from './claude/conversation.ts'
export {
  type LaunchOptions,
  PERMISSION_MODES,
  normalizePermissionMode,
  claudeLaunchLine,
  type SpawnWrapperOptions,
  buildSpawnWrapper,
  launchInScreen,
  resolveClaudeBin,
  spawnSession,
} from './claude/launch.ts'
export { type Note, nextRepeat, readNotes, noteWhat, notesList } from './notes.ts'
export { forgetDmChannels } from './dm-channel.ts'
export {
  FAILURE_TYPES,
  validPlugins,
  sessionMessagesProblem,
  ALWAYS_KEPT_PLUGIN_IDS,
  readInstalledPluginIds,
  resolvePlugins,
  buildBotSettings,
} from './claude/settings.ts'
export {
  sameFolder,
  PROJECT_NAME_RE,
  parseProjects,
  readCurrentProject,
  type ResolvedProject,
  resolveProject,
  type SwitchResult,
  switchProject,
  settleProject,
} from './projects.ts'
export { type Honoured } from './requests.ts'
export {
  type WakeMessage,
  type ReplyContext,
  WAKE_PROMPT,
  buildWakeFile,
  type NotesWake,
  type Wake,
  NOTE_WAKE_PROMPT,
  buildNotesWakeFile,
} from './claude/wake-text.ts'
export { isOwnerDm, idleActivityFor, type ConnectDeps, connectBot, connectAndMonitor } from './gateway.ts'
export { type SettingKey, parseSettingValue, saveBotSetting } from './bot-settings.ts'
export {
  type CommandRequest,
  type PendingCommand,
  type Activity,
  IDLE_COMMANDS,
  parseIdleCommand,
  cleanProjectText,
  nextConversationText,
} from './commands.ts'
export {
  TRANSCRIPT_TAIL_WINDOWS,
  type TranscriptFacts,
  transcriptFacts,
  transcriptActivityAt,
} from './claude/transcript.ts'
export { wakeFromPayload, type WakeIO, wakingBot, handleWake, adoptSession } from './wake.ts'
export { type MonitorIO, monitorTick, startLockMonitor } from './monitor.ts'

// ── Auto-sync from the installed plugin ────────────────────────────────────────
// Updating the plugin changes Claude Code's copy of it, not the files this daemon
// and its session hooks run from. At boot and every 60s the daemon compares the
// two by version:
//   newer    update: dependencies, a self-check of the new daemon, then the
//            files, sentinel.ts last; exit
//   equal    reconcile: restore companion files that are missing or differ
//   older    skip: a stale snapshot must not downgrade us
// launchd/systemd's KeepAlive restarts the daemon after an exit.

const PLUGIN_SYNC_INTERVAL_MS = 60_000
const SYNC_RETRY_AFTER_MS = 60 * 60_000  // After a failure, for the same version
const INSTALL_TIMEOUT_MS = 120_000
const SELFCHECK_TIMEOUT_MS = 60_000
const STAGED_DAEMON = 'sentinel.next.ts'  // The new daemon, until it has passed its check
const PLUGIN_KEY = 'discord-sentinel@discord-sentinel'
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

/**
 * Parse a SemVer string into a numeric triple. Pre-release / build metadata
 * is ignored — only major.minor.patch participate in comparisons.
 */
function parseSemver(v: string | null): [number, number, number] | null {
  if (!v) return null
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)]
}

function semverCompare(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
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
function readVersion(path: string): string | null {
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
  let best: { path: string; semver: [number, number, number]; mtimeMs: number } | null = null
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

/** One sync check. Once a restart is due, all that is left is to ask for it. */
export async function runPluginSync(o: SyncOptions): Promise<void> {
  if (o.state.busy) return
  if (o.state.restarting) return restartWhenQuiet(o)
  o.state.busy = true
  let version: string | null = null
  try {
    const source = findSyncSource(o.pluginsDir)
    version = source && readVersion(pluginManifest(source))
    if (!source || !version) return
    if (o.now() - (o.state.failedAt.get(version) ?? -Infinity) < SYNC_RETRY_AFTER_MS) return
    await syncOnce(o, source, version)
  } catch (err: any) {
    if (version) o.state.failedAt.set(version, o.now())
    log(`Auto-sync failed: ${err.message}`)
  } finally {
    o.state.busy = false
  }
}

function installDependencies(cwd: string): Promise<void> {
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

// ── Channel auto-provisioning ──────────────────────────────────────────────────
/**
 * The allowFrom list of a bot's access.json with the owner in it, and the
 * previous owner out if the owner changed or was cleared. Null when it can stay
 * as it is.
 */
export function updateAllowlist(allowFrom: unknown, owner: string, previousOwner: string): unknown[] | null {
  if (!owner && !previousOwner) return null
  const current: unknown[] = Array.isArray(allowFrom) ? allowFrom : []
  const next = current.filter(id => id === owner || !previousOwner || id !== previousOwner)
  if (owner && !next.includes(owner)) next.push(owner)
  return next.length === current.length && next.every((id, i) => id === current[i]) ? null : next
}

/** Keep the owner on the allowlist of a channel that already has one. */
function allowOwner(botName: string, accessFile: string, owner: string, previousOwner: string) {
  try {
    const access = JSON.parse(readFileSync(accessFile, 'utf8'))
    const allowFrom = updateAllowlist(access.allowFrom, owner, previousOwner)
    if (!allowFrom) return
    writePrivateFile(accessFile, JSON.stringify({ ...access, allowFrom }, null, 2))
    log(`[${botName}] Updated the owner in access.json`)
  } catch (err: any) {
    log(`[${botName}] Left access.json as it is: ${err.message}`)
  }
}

/**
 * Write every bot's channel config. The owner applied here is remembered in
 * .owner, so that a change made while the daemon was down is still a change. A
 * null owner is one that cannot be read: allowlists and the record stay as they are.
 */
export function provisionChannels(registry: Record<string, BotConfig>, owner: string | null) {
  const entries = Object.entries(registry)
  // With no bot to apply it to, the previous owner must not be forgotten.
  if (!entries.length) return
  const record = join(SENTINEL_DIR, '.owner')
  let previousOwner = ''
  try { previousOwner = readFileSync(record, 'utf8').trim() } catch {}
  for (const [name, config] of entries) provisionChannel(name, config, owner, previousOwner)
  forgetDmChannels(entries.map(([name]) => name), owner)
  if (owner !== null) writePrivateFile(record, `${owner}\n`)
}

function provisionChannel(botName: string, config: BotConfig, owner: string | null, previousOwner: string) {
  const channelDir = join(CHANNELS_DIR, `discord-${botName}`)
  mkdirSync(channelDir, { recursive: true, mode: 0o700 })

  const envFile = join(channelDir, '.env')
  writePrivateFile(envFile, `DISCORD_BOT_TOKEN=${config.token}\n`)

  const accessFile = join(channelDir, 'access.json')
  if (existsSync(accessFile)) {
    if (owner !== null) allowOwner(botName, accessFile, owner, previousOwner)
  } else if (owner) {
    writePrivateFile(accessFile, JSON.stringify({
      dmPolicy: 'allowlist',
      allowFrom: [owner],
      groups: {},
      pending: {},
    }, null, 2))
  }

  mkdirSync(join(channelDir, 'approved'), { recursive: true })
  mkdirSync(join(channelDir, 'inbox'), { recursive: true })

  log(`[${botName}] Channel config provisioned at ${channelDir}`)
}

// ── Registry management ────────────────────────────────────────────────────────
interface Registry {
  config: PoolConfig
  bots: Record<string, BotConfig>
}

/**
 * Parse bots.json. Returns null when the text is not a JSON object. A setting
 * missing from _config takes its default: an owner removed from the file must
 * stop being authorised.
 */
export function parseRegistry(text: string, defaults: PoolConfig): Registry | null {
  let raw: any
  try { raw = JSON.parse(text) } catch { return null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { _config, ...botEntries } = raw
  const owner = _config?.owner_id
  const config: PoolConfig = {
    // Text only: JSON.parse rounds an unquoted Discord id to another number.
    owner_id: typeof owner === 'string' ? owner : '',
    default_project: (typeof _config?.default_project === 'string' && _config.default_project) || defaults.default_project,
  }
  // Not the same as cleared, which is absent, null or "".
  if (owner !== undefined && owner !== null && typeof owner !== 'string') config.owner_id_malformed = true
  return { config, bots: botEntries }
}

function loadBots(): Registry | null {
  let text: string
  try {
    text = readFileSync(BOTS_FILE, 'utf8')
  } catch {
    log('No bots.json found — empty registry')
    return { config: DEFAULT_POOL, bots: {} }
  }
  return parseRegistry(text, DEFAULT_POOL)
}

/** The registry entries that can be loaded, and a line about each that cannot. */
export function usableBots(entries: Record<string, unknown>): { bots: Record<string, BotConfig>; problems: string[] } {
  const bots: Record<string, BotConfig> = {}
  const problems: string[] = []
  for (const [name, entry] of Object.entries(entries)) {
    // The value is never quoted back: it may hold a token.
    if (!isValidBotName(name)) {
      problems.push(`Skipping bot ${JSON.stringify(name)}: names must match ${BOT_NAME_RE.source}`)
    } else if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof (entry as any).token !== 'string') {
      problems.push(`Skipping bot ${JSON.stringify(name)}: it needs to be an object with a "token" string`)
    } else {
      bots[name] = entry as BotConfig
    }
  }
  return { bots, problems }
}

/** What applying a registry does to the bots that are running. Tests replace it. */
export interface RegistryIO {
  stopMonitor: (state: BotState) => void
  disconnect: (botName: string, state: BotState) => Promise<void>
  connectAndMonitor: (botName: string, state: BotState) => Promise<void>
  removed?: (botName: string, state: BotState, project: string) => void  // An idle bot was moved back to default
}

const registryIO: RegistryIO = {
  stopMonitor: stopLockMonitor,
  disconnect: disconnectBot,
  connectAndMonitor: (botName, state) => connectAndMonitor(botName, state),
  removed: (botName, state, project) => notifyBot(botName, state, 'project_removed', { notify: notifyOwner }, { urgent: true, vars: { project } }),
}

/**
 * Bring the running bots in line with a registry: drop the ones that are gone,
 * connect the new ones, and give the rest their new settings. A bot that keeps
 * its token keeps its connection and takes the new config, which is what its
 * next launch reads.
 */
export async function applyRegistry(
  registry: Record<string, BotConfig>,
  running: Map<string, BotState>,
  io: RegistryIO = registryIO,
) {
  for (const [name, state] of running) {
    if (!(name in registry)) {
      log(`[${name}] Removed from registry — disconnecting`)
      io.stopMonitor(state)
      await io.disconnect(name, state)
      running.delete(name)
    }
  }

  for (const [name, config] of Object.entries(registry)) {
    const existing = running.get(name)
    if (!existing) {
      const state = newBotState(config)
      running.set(name, state)
      await io.connectAndMonitor(name, state)
    } else if (existing.config.token !== config.token) {
      // Settled before the first await: nothing can look at the bot in between.
      existing.config = config
      // Another bot account has another channel with the owner.
      existing.dmChannel = undefined
      rmSync(dmChannelFile(name), { force: true })
      settleIdle(name, existing, io)
      log(`[${name}] Token changed — reconnecting`)
      io.stopMonitor(existing)
      await io.disconnect(name, existing)
      await io.connectAndMonitor(name, existing)
    } else {
      existing.config = config
      settleIdle(name, existing, io)
    }
  }
}

/**
 * A project taken out of the configuration: the bot goes back to its own, unless a
 * session is running or starting, whose files these are. Said once to the owner.
 */
function settleIdle(botName: string, state: BotState, io: Pick<RegistryIO, 'removed'>) {
  if (state.status === 'active' || state.status === 'spawning') return
  const settled = settleProject(botName, state.config)
  if (settled.removed) io.removed?.(botName, state, settled.removed)
}

async function syncBots() {
  const loaded = loadBots()
  if (!loaded) {
    // A typo in a hand edit must not take every bot offline.
    log('bots.json is not valid JSON — keeping the current bots until it is fixed')
    return
  }
  const { config } = loaded
  // Checked before anything uses a name: provisioning writes the token to a path
  // built from it.
  const { bots: registry, problems } = usableBots(loaded.bots)
  for (const problem of problems) log(problem)
  for (const [name, bot] of Object.entries(registry)) {
    for (const problem of parseProjects(bot.projects).problems) log(`[${name}] ${problem}`)
    const ignored = sessionMessagesProblem(name, bot.session_messages)
    if (ignored) log(ignored)
  }
  setPoolConfig(config)
  if (poolConfig.owner_id_malformed) log('owner_id must be a quoted string in bots.json — DMs are ignored until it is')
  else if (!poolConfig.owner_id) log('owner_id is not set in bots.json — DMs are ignored until it is')

  // bots.json holds the bot tokens. Only tighten a mode that needs it: a chmod
  // is itself a change the registry watcher reacts to.
  try {
    if (statSync(BOTS_FILE).mode & 0o077) chmodSync(BOTS_FILE, 0o600)
  } catch {}
  provisionChannels(registry, poolConfig.owner_id_malformed ? null : poolConfig.owner_id)
  await applyRegistry(registry, bots)
  publishStatus()
}

// ── Watch bots.json for changes ────────────────────────────────────────────────
// Watch the DIRECTORY instead of the file. On macOS, fs.watch watches the inode,
// not the path. When jq/mv atomically replaces bots.json, the old inode is deleted
// and the file watcher goes deaf. Watching the directory catches all changes
// including atomic replacements.
let reloadDebounce: ReturnType<typeof setTimeout> | null = null

function watchRegistry() {
  watch(SENTINEL_DIR, (_, filename) => {
    if (filename === 'bots.json') {
      if (reloadDebounce) clearTimeout(reloadDebounce)
      reloadDebounce = setTimeout(() => {
        log('bots.json changed — reloading')
        syncBots().catch(err => log(`Reload error: ${err.message}`))
      }, 500)
    }
  })
}

// ── Graceful shutdown ──────────────────────────────────────────────────────────
async function shutdown() {
  log('Shutting down...')
  // A stopped daemon must not be read as running while its file is still fresh.
  setPublishStatus(() => {})
  removeStatus()
  for (const [name, state] of bots) {
    stopLockMonitor(state)
    await disconnectBot(name, state)
  }
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// ── Main ───────────────────────────────────────────────────────────────────────
// Guarded so sentinel.test.ts can import the helpers above without booting the
// daemon. `bun sentinel.ts` (the launchd/systemd entrypoint) still runs all of this.
if (import.meta.main && process.argv.includes('--selfcheck')) {
  // Run by an update before this file replaces the daemon: getting here means it
  // and its dependencies load. Starts nothing and writes nothing.
  console.log(readVersion(join(import.meta.dir, 'package.json')) ?? readVersion(join(import.meta.dir, '..', 'package.json')) ?? 'unknown')
  process.exit(0)
}

if (import.meta.main) {
  createSentinelDirs()
  restrictLogPermissions()
  log('Discord Sentinel starting...')
  try { chmodSync(SENTINEL_DIR, 0o700) } catch {}  // tokens live here: bots.json and the spawn wrappers
  pruneOldLogs()
  setInterval(pruneOldLogs, DAY_MS)
  if (process.env.CLAUDECODE) {
    log('Started from inside a Claude Code session; its session markers are removed from the sessions this daemon starts')
  }
  // Read once: an update rewrites package.json before this process has exited.
  const version = readVersion(join(SENTINEL_DIR, 'package.json')) ?? 'unknown'
  const startedAt = Date.now()
  const statusFile = join(SENTINEL_DIR, 'status.json')
  setPublishStatus(createStatusPublisher(statusFile, now => buildStatus({
    version, pid: process.pid, startedAt, now, bots, defaultProject: poolConfig.default_project,
  })))
  setRemoveStatus(() => rmSync(statusFile, { force: true }))
  // Before any bot can start a session: completes an upgrade made by an older
  // daemon, which copied only some of the files the sessions' hooks need.
  removeObsoleteFiles(SENTINEL_DIR)
  const autoSync = process.env.SENTINEL_DISABLE_AUTOSYNC !== '1'
  const syncState = createSyncState()
  const sync = (notify: SyncOptions['notify'], holdRestart = false) => runPluginSync({
    destDir: SENTINEL_DIR, pluginsDir: PLUGINS_DIR, state: syncState, now: Date.now,
    install: installDependencies, selfCheck: selfCheckDaemon, notify, holdRestart,
    wakingBot: () => wakingBot(bots),
    restart: () => process.exit(0),  // KeepAlive starts the new code
  })
  // The owner and the tokens are not loaded yet: hold messages, and any restart,
  // until they are.
  const bootMessages: string[] = []
  if (autoSync) await sync(async message => { bootMessages.push(message) }, true)

  await syncBots()
  for (const message of bootMessages) await notifyOwner(message)
  if (syncState.restarting) await sync(notifyOwner)
  watchRegistry()
  setInterval(() => publishStatus(), STATUS_CHECK_MS)
  log(`Sentinel running — managing ${bots.size} bot(s), owner: ${poolConfig.owner_id || 'not set — DMs ignored'}`)

  // Notify owner on startup (useful for crash recovery detection via launchd KeepAlive)
  notifyOwner(`Sentinel started — managing ${bots.size} bot(s)`).catch(() => {})

  if (autoSync) setInterval(() => sync(notifyOwner), PLUGIN_SYNC_INTERVAL_MS)
}
