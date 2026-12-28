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

import { chmodSync, rmSync } from 'fs'
import { join } from 'path'
import { notifyOwner } from './discord-api.ts'
import { disconnectBot } from './gateway.ts'
import { log, restrictLogPermissions, pruneOldLogs, DAY_MS } from './log.ts'
import { stopLockMonitor } from './monitor.ts'
import { createSentinelDirs, SENTINEL_DIR, PLUGINS_DIR } from './paths.ts'
import { syncBots, watchRegistry } from './registry.ts'
import { bots, poolConfig } from './state.ts'
import {
  setPublishStatus,
  publishStatus,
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
import { dailyUpdateCheck, realUpdateIO, setUpdateHooks } from './update.ts'
import { wakingBot } from './wake.ts'

// The daemon's public names, which the tests import from the built file.
export { resolveSentinelDir, createSentinelDirs, BOT_NAME_RE, isValidBotName, runDirFor } from './paths.ts'
export { type BotState, newBotState, markLaunched } from './state.ts'
export { redactSecrets, pruneLogs } from './log.ts'
export { MESSAGES, renderMessage, agoText, spanText } from './messages.ts'
export { type CommandRef, sendReply } from './discord-api.ts'
export { matchScreenSessions, quitScreen, listScreenIds } from './screen.ts'
export {
  type ScreenState,
  classifyScreen,
  readWhenComplete,
  captureScreen,
  dialogOpen,
} from './claude/prompts.ts'
export {
  NOTE_LINE,
  type TypeResult,
  noteLineTyped,
  type TypeIO,
  typeLine,
  GOAL_MAX,
  goalText,
  literalForScreen,
  stuffChunks,
  commandTyped,
  typeCommand,
} from './claude/typing.ts'
export { type TickInput, type KillReason, type TickDecision, decideTick } from './tick.ts'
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
  type SyncOutcome,
  selfCheckDaemon,
} from './sync.ts'
export { type StatusFile, buildStatus, createStatusPublisher } from './status-file.ts'
export { updateAllowlist, provisionChannels } from './channels.ts'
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
  nextConversationText,
} from './claude/conversation.ts'
export {
  type LaunchOptions,
  claudeLaunchLine,
  type SpawnWrapperOptions,
  buildSpawnWrapper,
  launchInScreen,
  resolveClaudeBin,
  spawnSession,
} from './claude/launch.ts'
export {
  type AgentsRun,
  type OpenSession,
  type TranscriptTail,
  type SessionsDeps,
  listOpenSessions,
  readTranscriptTail,
  sessionsAnswer,
  sessionNumbers,
  forgetSessionList,
  sessionNotice,
} from './claude/open-sessions.ts'
export { type Watch, readWatch, watchOn, watchOff, watchTick, WATCH_QUIET_MS, WATCH_EVERY_MS } from './sessions-watch.ts'
export { type PendingTake, TAKE_WAIT_MS, carryOutTake, refuseTakeNow, type TakeRequest, parseTake, takeAsleep, backAsleep, leaveTake } from './take.ts'
export {
  type Taken,
  readTaken,
  readLastCopy,
  takeOnDisk,
  returnOnDisk,
  settleTake,
  currentCopy,
  takenDisplayName,
  consumeTakeLost,
} from './taken.ts'
export { permissionFromTranscript, stricterMode } from './claude/settings.ts'
export { type Note, nextRepeat, readNotes, noteWhat, notesList } from './notes.ts'
export { forgetDmChannels } from './dm-channel.ts'
export { formatTokens, trackUsage, usageAnswerFor, readUsageLedger } from './usage.ts'
export {
  PERMISSION_MODES,
  normalizePermissionMode,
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
  cleanProjectText,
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
export { isOwnerDm, type ConnectDeps, connectBot, connectAndMonitor } from './gateway.ts'
export { type SettingKey, parseSettingValue, saveBotSetting } from './bot-settings.ts'
export {
  type CommandRequest,
  handleCommandRequest,
  type PendingCommand,
  type Activity,
  IDLE_COMMANDS,
  parseIdleCommand,
  activityOf,
  settingHasToWait,
} from './commands.ts'
export {
  TRANSCRIPT_TAIL_WINDOWS,
  type TranscriptFacts,
  transcriptFacts,
  transcriptActivityAt,
  type GoalFacts,
  goalFacts,
} from './claude/transcript.ts'
export { respawnFresh, reclaimBot } from './reclaim.ts'
export { wakeFromPayload, type WakeIO, wakingBot, handleWake, adoptSession } from './wake.ts'
export { type MonitorIO, monitorTick, startLockMonitor } from './monitor.ts'
export { gatherTick } from './monitor-inputs.ts'
export { parseRegistry, usableBots, type RegistryIO, applyRegistry } from './registry.ts'
export { idleActivityFor } from './presence.ts'
export { type UpdateState, type UpdateIO, newUpdateState, dailyUpdateCheck, updateAnswer } from './update.ts'
export { COMMAND_TIMEOUT_MS, type TypedCommand, typedRequest, goalReport } from './typed-command.ts'

const UPDATE_FIRST_CHECK_MS = 5 * 60_000  // After the start, once the bots are up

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
// Guarded so the tests can import the helpers above without booting the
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
  const sync = (notify: SyncOptions['notify'], holdRestart = false, force = false) => runPluginSync({
    destDir: SENTINEL_DIR, pluginsDir: PLUGINS_DIR, state: syncState, now: Date.now,
    install: installDependencies, selfCheck: selfCheckDaemon, notify, holdRestart, force,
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

  setUpdateHooks(() => sync(notifyOwner, false, true), notifyOwner, version === 'unknown' ? null : version)
  if (autoSync) {
    const lookForUpdate = () => { if (!poolConfig.check_updates_off) void dailyUpdateCheck(realUpdateIO()) }
    setTimeout(() => { lookForUpdate(); setInterval(lookForUpdate, DAY_MS) }, UPDATE_FIRST_CHECK_MS)
  }
}
