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

import { readFileSync, mkdirSync, existsSync, watch, statSync, chmodSync, rmSync, join } from './external.ts'
import { sessionMessagesProblem } from './claude/settings.ts'
import { notifyOwner } from './discord-api.ts'
import { forgetDmChannels, dmChannelFile } from './dm-channel.ts'
import { disconnectBot, connectAndMonitor } from './gateway.ts'
import { log, restrictLogPermissions, pruneOldLogs, DAY_MS } from './log.ts'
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
import {
  readVersion,
  removeObsoleteFiles,
  createSyncState,
  type SyncOptions,
  runPluginSync,
  installDependencies,
  selfCheckDaemon,
  PLUGIN_SYNC_INTERVAL_MS,
} from './sync.ts'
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
export {
  type RuntimeFile,
  DEFAULT_RUNTIME_FILES,
  parseRuntimeManifest,
  pickInstallPath,
  decideSync,
  reconcileRuntimeFiles,
  removeObsoleteFiles,
  type SyncState,
  createSyncState,
  type SyncOptions,
  runPluginSync,
  selfCheckDaemon,
} from './sync.ts'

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
