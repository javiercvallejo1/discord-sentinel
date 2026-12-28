// What the daemon holds in memory: the bot and pool settings from bots.json and the state of every bot.

import { Client } from 'discord.js'
import { homedir } from 'os'
import { join } from 'path'
import type { ResumeMode } from './claude/conversation.ts'
import type { Wake, NotesWake } from './claude/wake-text.ts'
import type { PendingCommand, Activity } from './commands.ts'
import type { PendingTake } from './take.ts'
import type { TypedCommand } from './typed-command.ts'

// Bounded retry on gateway reclaim. The lock monitor ticks every 3s; 10 attempts
// = 30s of churn before we crash-restart. Long enough to ride out transient
// races (lock cleanup vs. respawn), short enough to avoid silent zombie loops.
export const MAX_RECLAIM_ATTEMPTS = 10

// ── Types ──────────────────────────────────────────────────────────────────────
export interface BotConfig {
  token: string
  project?: string
  label: string
  approval_channel?: string
  timeout_hours?: number  // Kill the session N hours after it started. Omit or 0 to disable (default)
  auto_recover_rate_limit?: boolean  // Auto-recover when Claude rate-limit prompt blocks the session (default: true)
  model?: string  // Optional: passed to claude --model. Omit to inherit from ~/.claude/settings.json. Examples: "sonnet", "opus", "opusplan", "claude-fable-5"
  effort?: string  // Optional: passed to claude --effort (low|medium|high|xhigh|max). Omit to inherit effortLevel from ~/.claude/settings.json.
  permission_mode?: string | null  // Optional: "bypass" (default, no permission prompts) or one of PERMISSION_MODES. See normalizePermissionMode.
  idle_timeout_minutes?: number  // End the session N minutes after its last turn. Omit or 0 to disable (default)
  new_conversation_after_hours?: number  // A wake starts a new conversation when the saved one was last written more than this many hours ago. Omit for never.
  plugins?: string[]  // Plugins the bot's sessions keep besides Discord and remember: "name@marketplace" or a bare "name". Omit for no restriction; [] keeps only the Discord channel plugin and `remember`, which are always kept.
  projects?: Record<string, string>  // More project folders the bot can work in, one at a time: name to absolute folder. "default" is the bot's `project`.
  session_messages?: string  // "accept" or "refuse" messages from other sessions. Omit for Claude Code's own default.
}

export interface PoolConfig {
  owner_id: string
  owner_id_malformed?: true  // Set in bots.json, but not as text
  default_project: string
  check_updates_off?: true  // _config.check_updates is false: no daily look for a newer version
}

export interface BotState {
  config: BotConfig
  client: Client | null
  status: 'idle' | 'active' | 'errored' | 'disconnecting' | 'connecting' | 'spawning'
  retryCount: number
  retryTimer: ReturnType<typeof setTimeout> | null
  lockCheckTimer: ReturnType<typeof setInterval> | null
  reclaimAttempts?: number  // Consecutive failed gateway reclaims; trips a crash-restart at MAX_RECLAIM_ATTEMPTS
  tickRunning?: boolean  // The monitor tick is async; a new one waits for it
  failureHandledAt?: number  // mtime of the last failure.json acted on
  notifiedAt?: Record<string, number>  // Last notification per message key (cooldown)
  lastWakeAt?: number  // Start of the cooldown after a DM started a session
  cooldownAnswered?: boolean  // A DM in this cooldown has been answered
  // About the current session; cleared by resetSessionState.
  usageAt?: number  // When tokens were last counted
  sessionStartedAt?: number  // For a session this daemon launched: just before the launch
  expectReady?: boolean  // This daemon launched the session with a settings file, so its hooks should report in
  launchedPinned?: boolean  // That launch used --resume <pinned id>
  freshRetried?: boolean  // A fresh relaunch was already made for this wake
  readyAt?: number  // When the session first reported in
  notReadyNotified?: boolean
  pendingWake?: Wake  // What woke it, kept until a turn ends, for at most WAKE_PENDING_MS
  noteLaunch?: NotesWake  // The notes in delivery: carried by this launch, until a turn of it ends cleanly
  endReported?: boolean  // A notice has said what is wrong with this session: its end needs no other about notes
  screenMisses?: number  // Consecutive trustworthy screen listings without this session
  tickCount?: number  // Throttles the screen checks
  skippedKills?: number  // Kills in a row put off because screens could not be listed
  limitPrompt?: { transcriptMtime?: number }  // The last screen check showed the usage-limit prompt
  noticeSent?: { key: string; failureAt?: number }  // Sent ahead of a kill that had to wait
  sessionPid?: number  // For status.json
  sessionId?: string  // From this session's pin, for status.json
  newPending?: boolean  // The session was ended for /new: the conversation is reset once it is gone
  continuePending?: boolean  // The session was ended for /continue: the other conversation is pinned once it is gone
  pendingTake?: PendingTake  // A /take or /back that waits for this session's work to end; its answer is owed
  pendingCommand?: PendingCommand  // A saved setting that waits for this session to end; its answer is owed
  // These two are answered or dropped by the monitor, not cleared by resetSessionState:
  // the goal of a wake must outlive a fresh relaunch.
  typed?: TypedCommand  // A /compact or /goal on its way into the session; its answer is owed
  clearing?: TypedCommand  // The same for /goal clear, which does not wait for it
  typedNote?: { wake: NotesWake; at: number }  // NOTE_LINE was entered for these; the hook's receipt is awaited
  noteReceiptAt?: number  // When the hook took noteLaunch from note.txt
  noteTypeRetryAt?: number  // After a line that could not be typed: no other try before this
  noteTypeBlockedSince?: number  // The first of the tries in a row that could not type
  activity?: Activity  // What the session was doing at the last tick that brought no command
  // About the bot's notes; these outlive a session.
  watchAt?: number  // The last check of the owner's sessions for /sessions on
  watching?: boolean  // One is under way
  dmChannel?: { id: string; owner: string }  // The owner's DM channel with this bot
  dmLookup?: boolean  // A lookup of it is under way
  dmLookupFailedAt?: number
  dmLookupLoggedAt?: number
  noteWakes?: number[]  // Starts of the note wakes of the last 24 hours
  noteRetryAt?: number  // After a note wake that did not get through: no other before this
  noteAttempts?: Map<string, number>  // Note id → wakes that carried it and never became ready
  noteByKill?: Map<string, number>  // Note id → when its typed line got no receipt: restart for it if idle
  noteNext?: Map<string, number>  // Repeating notes that could not be rewritten → not before this
  notesHeldAt?: number  // When the owner was last told that notes are held back
  noteWaitingTold?: Set<string>  // "<id>@<due>" of the notes the owner was told are waiting
}

export function newBotState(config: BotConfig): BotState {
  return { config, client: null, status: 'idle', retryCount: 0, retryTimer: null, lockCheckTimer: null }
}

/** Forget everything about the session that is over, or about to be replaced. */
export function resetSessionState(state: BotState) {
  state.sessionStartedAt = undefined
  state.expectReady = false
  state.launchedPinned = false
  state.freshRetried = false
  state.readyAt = undefined
  state.notReadyNotified = false
  state.pendingWake = undefined
  state.noteLaunch = undefined
  state.endReported = undefined
  state.screenMisses = 0
  state.tickCount = 0
  state.skippedKills = 0
  state.limitPrompt = undefined
  state.noticeSent = undefined
  state.newPending = undefined
  state.continuePending = undefined
  state.pendingCommand = undefined
  state.pendingTake = undefined
  state.typedNote = undefined
  state.noteReceiptAt = undefined
  state.noteTypeRetryAt = undefined
  state.noteTypeBlockedSince = undefined
  state.activity = undefined
  state.sessionPid = undefined
  state.sessionId = undefined
}

/**
 * Record a session this daemon has just launched. `startedAt` is from before the
 * launch: the session is ready once its hook touches run/<bot>/ready after that.
 */
export function markLaunched(
  state: BotState,
  startedAt: number,
  resume: ResumeMode['kind'],
  wake?: Wake,
  freshRetried = false,
) {
  resetSessionState(state)
  state.status = 'active'
  state.sessionStartedAt = startedAt
  state.expectReady = true
  state.launchedPinned = resume === 'pinned'
  state.freshRetried = freshRetried
  state.pendingWake = wake
  state.noteLaunch = wake && isNotesWake(wake) ? wake : undefined
}

// ── State ──────────────────────────────────────────────────────────────────────
export const bots = new Map<string, BotState>()
export const DEFAULT_POOL: PoolConfig = {
  owner_id: '',
  default_project: join(homedir(), 'Documents'),
}
export let poolConfig: PoolConfig = DEFAULT_POOL
export function setPoolConfig(value: PoolConfig) { poolConfig = value }

export const isNotesWake = (wake: Wake): wake is NotesWake => 'kind' in wake
