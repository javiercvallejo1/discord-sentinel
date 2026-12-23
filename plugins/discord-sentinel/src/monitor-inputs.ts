// The facts one monitor tick gathers about an awake session.

import { rmSync } from 'fs'
import { join } from 'path'
import { readSessionPin, findContinuation, REJECTED_PIN } from './claude/conversation.ts'
import { type ScreenState, classifyScreen } from './claude/prompts.ts'
import { readFailure, transcriptActivityAt, goalFacts } from './claude/transcript.ts'
import { isSessionActive, listsScreen, readPid, getLockPath } from './locks.ts'
import { log } from './log.ts'
import type { MonitorIO } from './monitor.ts'
import { deleteDeliveredNotes } from './note-delivery.ts'
import { runDirFor, mtimeOf, SENTINEL_DIR } from './paths.ts'
import { parseProjects, readCurrentProject, isDirectory } from './projects.ts'
import {
  pendingSwitch,
  clearSwitchRequests,
  continueRequestExists,
  newRequestExists,
  removeContinueRequest,
} from './requests.ts'
import type { BotState } from './state.ts'
import { type TickInput, lastTurnFailed, IDLE_TRANSCRIPT_SLACK_MS, WAKE_PENDING_MS } from './tick.ts'

const SCREEN_CHECK_TICKS = 5  // List and capture screens every N ticks (~15s)

/** What a screen check saw of this bot's screen. */
interface ScreenSighting {
  screen: ScreenState  // Null also when the screen is not there
}

/**
 * Every few ticks: list the screens, count this bot's as missing or not, and
 * look at it. Undefined when this tick learned nothing about what is on screen:
 * no check was due, or the listing or the capture could not be trusted.
 */
export async function checkScreen(botName: string, state: BotState, io: MonitorIO): Promise<ScreenSighting | undefined> {
  if (!isSessionActive(botName) || state.status !== 'active') return
  state.tickCount = (state.tickCount ?? 0) + 1
  if (state.tickCount % SCREEN_CHECK_TICKS !== 0) return
  const ids = io.listScreenIds()
  if (!ids) return
  state.skippedKills = 0
  const id = ids.find(id => listsScreen([id], botName))
  state.screenMisses = id ? 0 : (state.screenMisses ?? 0) + 1
  if (!id) return { screen: null }
  const text = await io.captureScreen(id)
  return text === null ? undefined : { screen: classifyScreen(text) }
}

/**
 * Collect what is known about a bot. Also latches readiness and what was seen on
 * screen, which build up over several ticks.
 */
export function gatherTick(botName: string, state: BotState, sighting: ScreenSighting | undefined, claudeDir?: string): TickInput {
  const sessionActive = isSessionActive(botName)
  const runDir = runDirFor(botName)
  // A pin from before this session says nothing about it: its transcript never changes.
  const found = readSessionPin(runDir)
  const pin = found && found.at >= (state.sessionStartedAt ?? 0) ? found : null

  if (sessionActive && state.status === 'active') {
    state.sessionPid = readPid(getLockPath(botName)) ?? undefined
    if (pin) state.sessionId = pin.sessionId
  }

  // A signal left over from an earlier session is no signal.
  const during = (name: string) => {
    const at = mtimeOf(join(runDir, name))
    return at !== undefined && at >= (state.sessionStartedAt ?? 0) ? at : undefined
  }

  // A request for the project the bot is already in changes nothing: dropped, the session stays.
  // So does one that cannot succeed: ending the session first would only lose it.
  let switchRequested = false
  const dropped: NonNullable<TickInput['dropped']> = []
  const { name: asked, unknown } = pendingSwitch(botName, state.config)
  for (const name of unknown) dropped.push({ name, why: 'unknown' })
  if (asked) {
    const target = asked === 'default' ? null : parseProjects(state.config.projects).projects[asked]
    if (asked === readCurrentProject(botName)) clearSwitchRequests(botName)
    else if (target && !isDirectory(target)) {
      clearSwitchRequests(botName)
      log(`[${botName}] Dropped a request to switch to ${asked}: its folder does not exist`)
      dropped.push({ name: asked, why: 'folder' })
    } else switchRequested = true
  }

  // A /new beats a /continue. Like a switch, one that cannot succeed is dropped and
  // the session stays; with a switch pending, the folder to look in is not this one.
  let continueRequested = continueRequestExists(botName)
  if (continueRequested && newRequestExists(botName)) {
    removeContinueRequest(botName)
    continueRequested = false
  } else if (continueRequested && sessionActive && state.status === 'active' && !switchRequested) {
    const { folder, found } = findContinuation(botName, state.config, SENTINEL_DIR, claudeDir)
    if (!found) {
      removeContinueRequest(botName)
      state.continuePending = undefined
      dropped.push({ name: folder, why: 'conversation' })
      continueRequested = false
    }
  }

  const readyAt = during('ready')
  if (
    state.status === 'active' && state.readyAt === undefined &&
    state.sessionStartedAt !== undefined && readyAt !== undefined
  ) {
    state.readyAt = readyAt
    rmSync(join(runDir, REJECTED_PIN), { force: true })  // The fresh conversation took over
    log(`[${botName}] Session ready`)
  }

  const stoppedAt = during('stopped-at')
  const failedAt = during('failure.json')
  const failure = failedAt === undefined ? undefined : readFailure(join(runDir, 'failure.json'), failedAt)
  const turnEndedAt = during('turn-ended')
  const promptedAt = during('prompted')
  // Not at ready: a session can die with its notes not dealt with.
  // A typed note has its own rule: settleTypedNote.
  if (state.status === 'active' && state.noteLaunch && state.noteReceiptAt === undefined && turnEndedAt !== undefined && !lastTurnFailed({ failure, turnEndedAt })) {
    deleteDeliveredNotes(botName, state)
  }
  // The first finished turn answers the waking DM. A session found dead after a
  // failed turn has answered nothing. A DM also stops counting as unanswered
  // after a while, or it would hold back restarts for good.
  const answered = turnEndedAt !== undefined && (sessionActive || !lastTurnFailed({ failure, turnEndedAt }))
  const expired = Date.now() - (state.sessionStartedAt ?? 0) >= WAKE_PENDING_MS
  if (answered || expired) state.pendingWake = undefined
  const transcriptMtime = pin ? mtimeOf(pin.transcriptPath) : undefined
  const turnOver = [stoppedAt, turnEndedAt].filter((at): at is number => at !== undefined).sort((a, b) => a - b)[0]
  const activityAt = pin ? transcriptActivityAt(pin.transcriptPath, transcriptMtime, turnOver) : undefined
  // A growing transcript is a working session whatever its goal: it is searched for one
  // only while a delivered note waits to be settled.
  const resting = activityAt !== undefined &&
    activityAt <= Math.max(stoppedAt ?? 0, turnEndedAt ?? 0) + IDLE_TRANSCRIPT_SLACK_MS

  const goal = pin && (resting || state.noteReceiptAt !== undefined) ? goalFacts(pin.transcriptPath) : undefined

  let screen: ScreenState = null
  let transcriptStill = false
  if (sighting && sessionActive && state.status === 'active') {
    screen = sighting.screen
    // A prompt that is gone may come back: its notice is due again.
    const sent = state.noticeSent?.key
    if ((sent === 'trust_prompt' && screen !== 'trust-prompt') || (sent === 'rate_limit_prompt' && screen !== 'rate-limit')) {
      state.noticeSent = undefined
    }
    // The usage-limit prompt counts from its second check in a row.
    if (screen === 'rate-limit') {
      const before = state.limitPrompt
      if (!before) screen = null
      transcriptStill = transcriptMtime !== undefined && before?.transcriptMtime === transcriptMtime
      state.limitPrompt = { transcriptMtime }
    } else {
      state.limitPrompt = undefined
    }
    // Hooks do not run while the trust prompt is up, so a ready session is
    // past it and the words are part of its conversation.
    if (screen === 'trust-prompt' && state.readyAt !== undefined) screen = null
  }

  return {
    status: state.status,
    sessionActive,
    screenMisses: state.screenMisses ?? 0,
    screen,
    transcriptStill,
    autoRecoverRateLimit: state.config.auto_recover_rate_limit !== false,
    now: Date.now(),
    sessionStartedAt: state.sessionStartedAt,
    readyAt: state.readyAt,
    notReadyNotified: !!state.notReadyNotified,
    expectReady: !!state.expectReady,
    launchedPinned: !!state.launchedPinned,
    freshRetried: !!state.freshRetried,
    wakePending: !!state.pendingWake,
    // bots.json is edited by hand: a number may arrive as text.
    timeoutHours: Number(state.config.timeout_hours) || 0,
    idleTimeoutMinutes: Number(state.config.idle_timeout_minutes) || 0,
    turnEndedAt,
    stoppedAt,
    promptedAt,
    transcriptMtime: activityAt,
    goalActive: goal?.state === 'active' && !goal.paused,
    transcriptFileAt: transcriptMtime,
    sleepRequested: during('sleep') !== undefined,
    // Any `new` file counts, whatever its age: a request is never lost.
    newRequested: newRequestExists(botName),
    switchRequested,
    continueRequested,
    ...(dropped.length ? { dropped } : {}),
    failure,
    failureHandledAt: state.failureHandledAt ?? 0,
    noteDue: false,  // monitorTick's to say: it needs more than files
  }
}
