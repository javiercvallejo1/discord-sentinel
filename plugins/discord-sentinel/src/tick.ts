// What one monitor tick decides about an awake session, from the facts it is given.

import type { ScreenState } from './claude/prompts.ts'
import { MESSAGES } from './messages.ts'
import type { BotState } from './state.ts'

// ── Tick decisions ─────────────────────────────────────────────────────────────
const NOT_READY_AFTER_MS = 2 * 60_000  // Also how long after a launch a death counts as a failed launch
export const IDLE_TRANSCRIPT_SLACK_MS = 3000  // The transcript is still written just after a turn ends
const NOTE_IDLE_GRACE_MS = 60_000  // How long after a turn a due note may end the session
export const NOTE_TYPE_RETRY_MS = 60_000
export const NOTE_TYPE_BLOCKED_MS = 10 * 60_000  // Not typed for this long: the session may be restarted for the note
export const NOTE_RECEIPT_MS = 60_000  // The prompt hook runs at once, also in the middle of a turn
export const NOTE_OVERDUE_MS = 30 * 60_000  // A note an awake bot has not taken by then: the owner is told
export const NOTE_GOAL_SETTLE_MS = 60_000  // A goal keeps a bot working: a turn ending this long after a note's receipt settles it
export const SETTINGS_IDLE_MS = 5000  // How long after a turn a saved model or effort may end the session
// A goal's loop can stall with the goal still set, so it holds a session only this long
export const GOAL_STALL_MS = 10 * 60_000
// Failures a session cannot recover from by trying again.
const ACCOUNT_FAILURES = ['oauth_org_not_allowed', 'account_on_hold']
export const FATAL_FAILURES = ['authentication_failed', ...ACCOUNT_FAILURES]

/** Everything one monitor tick knows about a bot. Times are epoch milliseconds. */
export interface TickInput {
  status: BotState['status']
  sessionActive: boolean
  screenMisses: number  // Consecutive trustworthy listings without this bot's screen
  screen: ScreenState  // 'rate-limit' only once two checks in a row have shown it
  transcriptStill: boolean  // The transcript time is known and did not change between those checks
  autoRecoverRateLimit: boolean
  now: number
  sessionStartedAt?: number
  readyAt?: number
  notReadyNotified: boolean
  expectReady: boolean  // True only for a session this daemon process launched with a settings file
  launchedPinned: boolean
  freshRetried: boolean
  wakePending: boolean  // The waking DM has had no finished turn yet
  timeoutHours: number
  idleTimeoutMinutes: number
  turnEndedAt?: number
  stoppedAt?: number
  promptedAt?: number  // When the last message started a turn
  transcriptMtime?: number  // When the transcript last showed activity: see transcriptActivityAt
  goalActive?: boolean  // The session works towards a goal that is not paused; asked only when a rule needs it
  transcriptFileAt?: number  // When the transcript file was last written, turn or not
  sleepRequested: boolean
  newRequested: boolean  // The model asked for a new conversation (run/<bot>/new)
  switchRequested: boolean  // The model asked for another project (a file in run/<bot>/switch/)
  continueRequested?: boolean  // The model asked for the folder's other conversation (run/<bot>/continue)
  // Requests dropped while looking, for the owner to be told. `name` is a project, or for 'conversation' the folder.
  dropped?: Array<{ name: string; why: 'folder' | 'unknown' | 'conversation' }>
  failure?: { type: string; at: number }
  failureHandledAt: number
  noteDue: boolean  // A note is due and a wake for it can be made now
  noteByTyping?: boolean  // Typing is how that note gets there: no restart for it
  typeNote?: boolean  // And a try can be made now
  takeAt?: number  // When the /take or /back that waits for this session to end arrived
  settingsAt?: number  // When the command whose saved setting waits for a new session arrived
}

export type KillReason = 'stale-screen' | 'sleep' | 'new' | 'continue' | 'switch' | 'trust-prompt' | 'rate-limit' | 'auth' | 'note' | 'settings' | 'take' | 'timeout' | 'idle'

export interface TickDecision {
  transition?: 'handoff' | 'reclaim' | 'respawn-fresh'
  kill?: KillReason
  notify?: string  // A key of MESSAGES
  type?: 'note'  // Type NOTE_LINE into the session
}

/** The hook gives turn-ended the failure's own time; a later clean turn is newer. */
export function lastTurnFailed(i: Pick<TickInput, 'failure' | 'turnEndedAt'>): boolean {
  return !!i.failure && (i.turnEndedAt === undefined || i.failure.at >= i.turnEndedAt)
}

/** Between the turns of a goal a session looks idle and is not. */
export function goalHolds(i: Pick<TickInput, 'goalActive' | 'transcriptFileAt' | 'transcriptMtime' | 'now'>): boolean {
  // From the file's own time: the check's records come after the turn and are none.
  const at = i.transcriptFileAt ?? i.transcriptMtime
  return !!i.goalActive && at !== undefined && i.now - at < GOAL_STALL_MS
}

/**
 * Whether the usage-limit prompt, seen on two checks, is what holds the session.
 * The words also turn up in conversations, so the turn state has to agree.
 */
function stuckAtLimit(i: TickInput): boolean {
  const failed = lastTurnFailed(i)
  const endedAt = failed ? i.failure!.at : i.turnEndedAt
  const inProgress = endedAt === undefined ||
    (i.transcriptMtime !== undefined && i.transcriptMtime > endedAt + IDLE_TRANSCRIPT_SLACK_MS)
  // A working session is stuck only if it has gone silent. One long silent tool
  // call with the words on screen can still be taken for that.
  if (inProgress) return i.transcriptStill
  // Idle since its last turn: only a turn that hit the limit leaves it stuck.
  // After a clean turn, or another failure, it is waiting for input.
  return failed && i.failure!.type === 'rate_limit'
}

/** The message about a failed turn. */
function failureKey(type: string): string {
  const own = `failure_${type}`
  if (own in MESSAGES) return own
  return ACCOUNT_FAILURES.includes(type) ? 'failure_account' : 'failure_other'
}

/** What to do about a bot now. The first matching rule wins. */
export function decideTick(i: TickInput): TickDecision {
  if (i.sessionActive && i.status === 'idle') return { transition: 'handoff' }

  if (!i.sessionActive && i.status === 'active') {
    // Dying soon, before it reported in, is what a failed launch looks like.
    const justLaunched = i.sessionStartedAt !== undefined && i.now - i.sessionStartedAt < NOT_READY_AFTER_MS
    const failedLaunch = i.expectReady && !i.readyAt && justLaunched
    if (failedLaunch && i.launchedPinned && !i.freshRetried) return { transition: 'respawn-fresh' }
    if (failedLaunch || i.wakePending) return { transition: 'reclaim', notify: 'wake_lost' }
    return { transition: 'reclaim' }
  }

  if (!i.sessionActive || i.status !== 'active') return {}

  if (i.screenMisses >= 2) return { kill: 'stale-screen' }
  // Both asked for: the conversation is reset as well, which is the more.
  if (i.sleepRequested && !i.newRequested && !i.continueRequested) return { kill: 'sleep' }
  if (i.newRequested) return { kill: 'new' }
  if (i.continueRequested) return { kill: 'continue' }
  if (i.switchRequested) return { kill: 'switch' }
  if (i.screen === 'trust-prompt') return { kill: 'trust-prompt', notify: 'trust_prompt' }
  if (i.screen === 'rate-limit' && i.autoRecoverRateLimit && stuckAtLimit(i)) return { kill: 'rate-limit', notify: 'rate_limit_prompt' }

  if (i.failure && i.failure.at > i.failureHandledAt) {
    const notify = failureKey(i.failure.type)
    return FATAL_FAILURES.includes(i.failure.type) ? { notify, kill: 'auth' } : { notify }
  }

  const { sessionStartedAt: started, stoppedAt } = i
  // When the note cannot be typed. Only a session with nothing in flight, and whose
  // last turn did not fail: it is ended, and woken again with the note.
  if (
    i.noteDue && !i.noteByTyping && !goalHolds(i) && !lastTurnFailed(i) && stoppedAt !== undefined && i.transcriptMtime !== undefined &&
    i.transcriptMtime <= stoppedAt + IDLE_TRANSCRIPT_SLACK_MS &&
    i.now - stoppedAt >= NOTE_IDLE_GRACE_MS
  ) return { kill: 'note' }

  // The same for a /take or /back: the session ends, and the bot moves while it is gone.
  if (
    i.takeAt !== undefined && !goalHolds(i) && stoppedAt !== undefined && stoppedAt >= i.takeAt && i.transcriptMtime !== undefined &&
    i.transcriptMtime <= stoppedAt + IDLE_TRANSCRIPT_SLACK_MS &&
    i.now - stoppedAt >= SETTINGS_IDLE_MS
  ) return { kill: 'take' }

  // The turn that carried the command is over and nothing is in flight: the next
  // message resumes the conversation with the new model or effort.
  if (
    i.settingsAt !== undefined && !goalHolds(i) && stoppedAt !== undefined && stoppedAt >= i.settingsAt && i.transcriptMtime !== undefined &&
    i.transcriptMtime <= stoppedAt + IDLE_TRANSCRIPT_SLACK_MS &&
    i.now - stoppedAt >= SETTINGS_IDLE_MS
  ) return { kill: 'settings' }

  if (i.timeoutHours > 0 && started && i.now - started >= i.timeoutHours * 3_600_000) return { kill: 'timeout' }

  if (
    i.idleTimeoutMinutes > 0 && !goalHolds(i) && stoppedAt && i.transcriptMtime !== undefined &&
    i.transcriptMtime <= stoppedAt + IDLE_TRANSCRIPT_SLACK_MS &&
    i.now - stoppedAt >= i.idleTimeoutMinutes * 60_000
  ) return { kill: 'idle' }

  // Busy or idle alike. Not while a prompt may be up, or the session is about to end.
  if (i.noteDue && i.typeNote && i.readyAt !== undefined && !lastTurnFailed(i) && i.screen === null && i.settingsAt === undefined && i.takeAt === undefined) {
    return { type: 'note' }
  }

  if (i.expectReady && !i.readyAt && started && i.now - started >= NOT_READY_AFTER_MS && !i.notReadyNotified) {
    return { notify: 'not_ready' }
  }
  return {}
}
export const WAKE_PENDING_MS = 30 * 60 * 1000  // Past this, a DM no longer counts as unanswered
