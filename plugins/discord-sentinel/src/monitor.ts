// The loop that watches an awake session until it ends.

import { rmSync } from 'fs'
import { join } from 'path'
import { spawnSession } from './claude/launch.ts'
import { captureScreen } from './claude/prompts.ts'
import { type TypeResult, typeLine, typeCommand, hasPromptHook } from './claude/typing.ts'
import {
  takeCommandRequest,
  handleCommandRequest,
  activityOf,
  settingHasToWait,
  answerCommand,
  changesText,
} from './commands.ts'
import { type CommandRef, notifyOwner, openDmChannel } from './discord-api.ts'
import { connectBot, disconnectBot } from './gateway.ts'
import { listsScreen, dropStaleLock, killSession } from './locks.ts'
import { log } from './log.ts'
import { renderMessage } from './messages.ts'
import { checkScreen, gatherTick } from './monitor-inputs.ts'
import { settleTypedNote, deliverByTyping, reportWaitingNotes } from './note-delivery.ts'
import { notifyBot } from './notify.ts'
import { runDirFor } from './paths.ts'
import {
  projectNames,
  parseProjects,
  SWITCH_FAILED_REASONS,
  readCurrentProject,
  cleanProjectText,
} from './projects.ts'
import { reclaimBot, respawnFresh } from './reclaim.ts'
import { anyRequestExists, announceHonoured, honourRequests } from './requests.ts'
import { listScreenIds } from './screen.ts'
import { settleTyped, typeDue, compacting } from './typed-command.ts'
import { type BotConfig, type BotState, bots, poolConfig, resetSessionState } from './state.ts'
import { publishStatus } from './status-file.ts'
import { NOTE_TYPE_BLOCKED_MS, decideTick } from './tick.ts'
import { trackUsage } from './usage.ts'
import { noteWakeNow, wakeForNotes } from './wake.ts'
import { type TakeDeps, TAKE_WAIT_MS, TAKE_OWNER_ACTIVE_MS } from './take.ts'
import { readTaken } from './taken.ts'
import { defaultSessionsDeps } from './claude/open-sessions.ts'
import { watchTick } from './sessions-watch.ts'

// ── Lock monitoring ────────────────────────────────────────────────────────────
const MONITOR_INTERVAL_MS = 3000
const SKIPPED_KILL_LOG_EVERY = 100  // ~5 minutes of ticks

/** What a monitor tick does beyond files and processes. Tests replace it. */
export interface MonitorIO {
  listScreenIds: () => string[] | null
  captureScreen: (sessionId: string) => string | null | Promise<string | null>
  notify: (message: string, viaBot: BotConfig, replyTo?: CommandRef) => Promise<void>
  connect: (botName: string, state: BotState) => Promise<void>
  isRegistered: (botName: string, state: BotState) => boolean  // False once removed from bots.json
  claudeDir?: string  // Where the saved conversations are (tests)
  // For notes. Without all of ownerId, disconnect and spawn no note wakes a bot.
  ownerId?: () => string
  openDm?: (config: BotConfig, ownerId: string) => Promise<string | null>
  disconnect?: (botName: string, state: BotState) => Promise<void>
  spawn?: typeof spawnSession
  typeLine?: (screenId: string, line: string) => Promise<TypeResult>  // Without it notes wake by restart only
  typeCommand?: (screenId: string, line: string) => Promise<TypeResult>
  take?: TakeDeps  // What /take looks at (tests)
}

export const monitorIO: MonitorIO = {
  listScreenIds: () => listScreenIds(),
  captureScreen,
  notify: notifyOwner,
  connect: connectBot,
  isRegistered: (botName, state) => bots.get(botName) === state,
  ownerId: () => poolConfig.owner_id,
  openDm: (config, ownerId) => openDmChannel(config.token, ownerId),
  disconnect: disconnectBot,
  spawn: spawnSession,
  typeLine: (screenId, line) => typeLine(screenId, line),
  typeCommand: (screenId, line) => typeCommand(screenId, line),
}

/** One look at a bot, and whatever it calls for. Skipped while one is still running. */
export async function monitorTick(botName: string, state: BotState, io: MonitorIO = monitorIO): Promise<void> {
  if (state.tickRunning) return
  state.tickRunning = true
  try {
    const hadWake = !!state.pendingWake
    watchTick(botName, state, io, io.take?.sessions ?? defaultSessionsDeps())
    // The one step that waits comes first, so that what follows is read after it.
    const sighting = await checkScreen(botName, state, io)
    const input = gatherTick(botName, state, sighting, io.claudeDir)
    if (state.status === 'active' && input.sessionActive) trackUsage(botName, state)
    for (const drop of input.dropped ?? []) {
      const names = projectNames(parseProjects(state.config.projects).projects).join(', ')
      if (drop.why === 'conversation') {
        notifyBot(botName, state, 'continue_none', io, { urgent: true, vars: { path: drop.name } })
      } else if (drop.why === 'folder') {
        notifyBot(botName, state, 'project_failed', io, { urgent: true, vars: { project: drop.name, reason: SWITCH_FAILED_REASONS.folder, current: readCurrentProject(botName) } })
      } else {
        notifyBot(botName, state, 'project_unknown', io, { urgent: true, vars: { name: cleanProjectText(drop.name), names } })
      }
    }
    // A /new, /continue or /project request with no session to carry it: the bot is idle, so honour it.
    if (state.status === 'idle' && !input.sessionActive && anyRequestExists(botName)) {
      announceHonoured(botName, state, honourRequests(botName, state.config, {}, io.claudeDir), io)
    }
    if (state.status === 'active') {
      settleTypedNote(botName, state, io, input)
      settleTyped(botName, state, io)
    }
    const looking = (state.status === 'idle' && !input.sessionActive) || (state.status === 'active' && input.sessionActive)
    const noteWake = looking && !state.typedNote ? noteWakeNow(botName, state, io) : undefined
    input.noteDue = state.status === 'active' && !!noteWake
    if (input.noteDue) {
      const typable = !!io.typeLine && hasPromptHook(botName)
      const lostAt = Math.max(...noteWake!.notes.map(n => state.noteByKill?.get(n.id) ?? -Infinity))
      const lost = lostAt > -Infinity
      const blocked = state.noteTypeBlockedSince !== undefined && input.now - state.noteTypeBlockedSince >= NOTE_TYPE_BLOCKED_MS
      input.noteByTyping = typable && !lost && input.readyAt !== undefined && !blocked
      // After a lost receipt an idle session is restarted; one that is not idle is typed at again in time.
      const again = !lost || (input.now - lostAt >= NOTE_TYPE_BLOCKED_MS && activityOf(input) !== 'idle')
      // One delivery at a time: noteLaunch holds the notes of one.
      input.typeNote = typable && again && !state.noteLaunch && input.now >= (state.noteTypeRetryAt ?? 0)
    }
    // A note is never typed into a copy of the owner's session. It waits while the owner is there,
    // then the session ends, and the bot delivers it in its own conversation.
    const onTake = state.status === 'active' && input.sessionActive && !!readTaken(botName)
    if (onTake && input.noteDue) {
      const ownerThere = (input.promptedAt !== undefined && input.now - input.promptedAt < TAKE_OWNER_ACTIVE_MS) || activityOf(input) !== 'idle'
      if (ownerThere) input.noteDue = false
      else { input.noteByTyping = false; input.typeNote = false }
    }
    const awake = state.status === 'active' && input.sessionActive
    const request = awake ? takeCommandRequest(botName, io.ownerId?.()) : undefined
    // /status says what the session was doing before the command's own turn.
    if (request) handleCommandRequest(botName, state, io, request, true)
    else if (awake) state.activity = activityOf(input)
    input.settingsAt = state.pendingCommand?.at
    input.takeAt = state.pendingTake?.at
    // A compaction must not be cut off, and looks like idleness until it is done.
    if (compacting(state)) {
      input.noteDue = false
      input.settingsAt = undefined
      input.takeAt = undefined
      input.idleTimeoutMinutes = 0
      input.timeoutHours = 0
    }
    const { transition, kill, notify, type } = decideTick(input)
    // Asleep. Nothing has waited since the bot was seen idle.
    if (noteWake && state.status === 'idle' && !transition) return await wakeForNotes(botName, state, io, noteWake)

    if (transition === 'handoff') {
      log(`[${botName}] Session started — handing off gateway`)
      await disconnectBot(botName, state)
      resetSessionState(state)
      state.status = 'active'
      state.sessionStartedAt = Date.now()
      state.reclaimAttempts = 0
    } else if (transition === 'reclaim') {
      // The session may have died before a tick could report its last failure.
      const { failure } = input
      const unreported = failure && failure.at > input.failureHandledAt && state.noticeSent?.failureAt !== failure.at
      if (unreported) state.failureHandledAt = failure.at
      const ended = { forNew: input.newRequested || !!state.newPending, forContinue: !!state.continuePending }
      await reclaimBot(botName, state, io, notify, unreported ? { type: failure.type, wakePending: hadWake } : undefined, ended)
    } else if (transition === 'respawn-fresh') {
      await respawnFresh(botName, state, io)
    } else {
      const owed = state.pendingCommand
      if (awake && owed && !kill && settingHasToWait(input, owed.at)) {
        state.pendingCommand = undefined
        answerCommand(botName, state, io, owed, renderMessage('setting_later', { label: state.config.label, changes: changesText(owed.saved) }))
      }
      const waiting = state.pendingTake
      if (awake && waiting && !kill && input.now - waiting.at >= TAKE_WAIT_MS) {
        state.pendingTake = undefined
        answerCommand(botName, state, io, waiting.ref, renderMessage('take_expired', { label: state.config.label }))
      }
      const failed = notify?.startsWith('failure_') ? input.failure : undefined
      const alreadySent = !!notify && state.noticeSent?.key === notify && state.noticeSent.failureAt === failed?.at
      // The last look before ending a session: is the lock's PID still it?
      let screenIsGone = false
      if (kill) {
        const ids = io.listScreenIds()
        if (!ids) {
          // A listing that keeps failing must not go unnoticed.
          state.skippedKills = (state.skippedKills ?? 0) + 1
          if (state.skippedKills === 1 || state.skippedKills % SKIPPED_KILL_LOG_EVERY === 0) {
            log(`[${botName}] Cannot list screen sessions — not ending ${botName} (${kill}) yet`)
          }
          // The notice does not wait: this may never pass. The owner is told, so
          // the death of this session is no news and its DM is answered.
          if (notify && !alreadySent) {
            state.noticeSent = { key: notify, failureAt: failed?.at }
            state.endReported = true
            state.expectReady = false
            state.pendingWake = undefined
            notifyBot(botName, state, notify, io, { urgent: true, type: failed?.type })
          }
          // Cannot tell, so end nothing yet. A kill the screen called for needs
          // the screen read again, which the next tick then does.
          if (input.screen) state.tickCount = (state.tickCount ?? 1) - 1
          return
        }
        state.skippedKills = 0
        screenIsGone = !listsScreen(ids, botName)
        if (kill === 'stale-screen' && !screenIsGone) {
          state.screenMisses = 0
          return
        }
      }
      // Every notice from here but "not ready yet" says why a session cannot go on.
      if (notify && notify !== 'not_ready') state.endReported = true
      if (failed) state.failureHandledAt = failed.at
      if (notify === 'not_ready') state.notReadyNotified = true
      if (kill) {
        log(`[${botName}] Ending session: ${kill}`)
        // We ended it, so its death says nothing about the launch.
        state.expectReady = false
        // The owner asked for it, or is about to be told. Otherwise the DM stays
        // pending, and reclaiming reports it lost.
        if (kill === 'sleep' || kill === 'new' || kill === 'continue' || kill === 'switch' || kill === 'note' || kill === 'settings' || kill === 'take' || notify) state.pendingWake = undefined
        if (kill === 'new') state.newPending = true
        if (kill === 'continue') state.continuePending = true
        state.screenMisses = 0
        state.limitPrompt = undefined
        // Without its screen the PID may be anyone's by now: never signal it.
        if (screenIsGone) dropStaleLock(botName)
        else killSession(botName)
        if (kill === 'sleep') rmSync(join(runDirFor(botName), 'sleep'), { recursive: true, force: true })
      }
      if (notify && !alreadySent) {
        const answersWake = !!failed && hadWake
        notifyBot(botName, state, notify, io, { urgent: !!kill || answersWake, type: failed?.type })
        if (answersWake) state.pendingWake = undefined
      }
      const typed = awake && !kill && await typeDue(botName, state, io, input)
      if (type === 'note' && !typed && !compacting(state)) await deliverByTyping(botName, state, io, noteWake!)
      if (awake && !kill && !onTake) reportWaitingNotes(botName, state, io, input.now)
    }
  } finally {
    state.tickRunning = false
  }
}

export function startLockMonitor(botName: string, state: BotState) {
  stopLockMonitor(state)  // One per bot: overlapping reloads can each ask for one
  state.lockCheckTimer = setInterval(() => {
    monitorTick(botName, state)
      .catch(err => log(`[${botName}] Monitor error: ${err.message}`))
      .finally(() => publishStatus())
  }, MONITOR_INTERVAL_MS)
}

export function stopLockMonitor(state: BotState) {
  if (state.lockCheckTimer) {
    clearInterval(state.lockCheckTimer)
    state.lockCheckTimer = null
  }
}
