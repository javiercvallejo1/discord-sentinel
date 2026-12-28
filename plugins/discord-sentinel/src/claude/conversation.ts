// Claude Code's conversation files: which one to resume, the pin, /new and /continue.

import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  lstatSync,
  copyFileSync,
  chmodSync,
  openSync,
  closeSync,
  fstatSync,
  rmSync,
  renameSync,
} from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { log } from '../log.ts'
import { mtimeOf, SENTINEL_DIR, UUID_RE, runDirFor, ensurePrivateDir } from '../paths.ts'
import { sameFolder, resolveProject } from '../projects.ts'
import type { BotConfig } from '../state.ts'

// ── Session resume detection ───────────────────────────────────────────────────
// Claude Code keeps per-project conversation logs at
//   ~/.claude/projects/<slug>/<session-id>.jsonl
// where <slug> is the project path with every non-alphanumeric character
// replaced by '-' (e.g. /a/b_c.d -> -a-b-c-d), not just slashes. Mirror that
// exactly or paths containing '_', '.' or spaces never match their real session
// dir and --continue is silently skipped on every relaunch. Trailing slashes are
// stripped because Claude resolves cwd without them before encoding.
//
// `claude --continue` needs one of those .jsonl files to exist. It is missing on
// a fresh project, and it goes missing again on a long-idle one: Claude sweeps
// session logs after `cleanupPeriodDays` (30 by default), so a bot that sat
// quiet for a month comes back to an empty dir. Either way claude exits within
// seconds ("No conversation found to continue"), the sentinel sees a dead PID
// and falls back to idle, and the bot looks like it is silently ignoring DMs.
// Only ask for --continue when there is actually something to continue.
export function projectSessionsDir(projectDir: string, claudeDir = join(homedir(), '.claude')): string {
  const slug = projectDir.replace(/\/+$/, '').replace(/[^a-zA-Z0-9]/g, '-')
  return join(claudeDir, 'projects', slug)
}

export function hasResumableSession(projectDir: string, claudeDir?: string): boolean {
  try {
    return readdirSync(projectSessionsDir(projectDir, claudeDir)).some(f => f.endsWith('.jsonl'))
  } catch {
    return false
  }
}

/** Why a launch starts a new conversation although the bot has a pin file. */
export type FreshReason = 'reset' | 'folder' | 'expired'

/** Which conversation a new session picks up. */
export type ResumeMode = { kind: 'pinned'; sessionId: string; fork?: true } | { kind: 'continue' } | { kind: 'fresh'; why?: FreshReason }

/** The conversation a bot's last session reported through its SessionStart hook. */
export interface SessionPin {
  sessionId: string
  transcriptPath: string
  cwd?: string  // The folder the session ran in; pins from 2.0 do not record it
  source: string
  at: number  // mtime of session.json in epoch ms; the JSON's own "at" only has second resolution
}

export { UUID_RE }

/** Null when there is no usable pin: no file, bad JSON, no UUID session_id or no transcript_path. */
export function readSessionPin(runDir: string): SessionPin | null {
  try {
    // Read and stat one open file, so a replacement in between cannot pair the
    // content of one session with the time of another.
    const fd = openSync(join(runDir, 'session.json'), 'r')
    try {
      const raw = JSON.parse(readFileSync(fd, 'utf8'))
      const { session_id: sessionId, transcript_path: transcriptPath, source, cwd } = raw ?? {}
      // The id ends up on a command line.
      if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return null
      if (typeof transcriptPath !== 'string' || !transcriptPath) return null
      return {
        sessionId,
        transcriptPath,
        cwd: typeof cwd === 'string' && cwd ? cwd : undefined,
        source: typeof source === 'string' ? source : '',
        at: fstatSync(fd).mtimeMs,
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * Whether a conversation last written at `transcriptMtime` is older than the
 * bot's `new_conversation_after_hours`. No usable limit (not a number above
 * zero) means never.
 */
export function conversationExpired(transcriptMtime: number, hours: unknown, now = Date.now()): boolean {
  const limit = conversationLimit(hours)
  return limit !== null && now - transcriptMtime > limit * 3_600_000
}

/** conversationExpired for a pin. One chosen with /continue was chosen on purpose, however old it is. */
export function pinExpired(pin: SessionPin, hours: unknown, now?: number): boolean {
  return pin.source !== 'continue' && conversationExpired(mtimeOf(pin.transcriptPath) ?? Date.now(), hours, now)
}

/** A bot's new_conversation_after_hours when it is a finite number above zero; null (never) otherwise. */
export function conversationLimit(hours: unknown): number | null {
  // The largest double and above is not a limit (the doctor reads it the same way).
  return typeof hours === 'number' && hours > 0 && hours < Number.MAX_VALUE ? hours : null
}

/**
 * What the next message does about the bot's conversation. `pinned`: the saved
 * one is resumed. `new-on-next-message`: a pin file exists but is not resumed (a
 * reset marker, an unusable file, a transcript that is gone; and, when the launch
 * folder and age limit are given, another folder or an expired conversation).
 * `none`: there is no pin file.
 */
export type ConversationState = 'pinned' | 'new-on-next-message' | 'none'

export function isResetMarker(runDir: string): boolean {
  try {
    return JSON.parse(readFileSync(join(runDir, 'session.json'), 'utf8'))?.reset === true
  } catch {
    return false
  }
}

export function conversationState(
  runDir: string,
  launch: { folder?: string; hours?: unknown; now?: number; named?: boolean; taken?: boolean } = {},
): ConversationState {
  if (!existsSync(join(runDir, 'session.json'))) return 'none'
  const pin = readSessionPin(runDir)
  const resume = chooseResume({
    pinFileExists: true,
    pin,
    transcriptExists: !!pin && existsSync(pin.transcriptPath),
    projectHasSessions: false,
    reset: isResetMarker(runDir),
    sameFolder: launch.folder === undefined || sameFolder(pin?.cwd, launch.folder, launch.named),
    namedProject: launch.named,
    expired: !launch.taken && !!pin && pinExpired(pin, launch.hours, launch.now),
    taken: launch.taken,
  })
  return resume.kind === 'pinned' ? 'pinned' : 'new-on-next-message'
}

/**
 * Start the bot's next conversation from scratch. The one place that does it:
 * `/new` and the age limit both come here. The saved conversation moves to
 * session.json.previous (one generation) and a marker takes its place: the file
 * still exists, so the next launch is fresh and never --continue.
 */
export function resetConversation(botName: string, sentinelDir = SENTINEL_DIR) {
  const runDir = runDirFor(botName, sentinelDir)
  const pin = join(runDir, 'session.json')
  const previous = join(runDir, 'session.json.previous')
  ensurePrivateDir(join(sentinelDir, 'run'))
  ensurePrivateDir(runDir)
  if (isResetMarker(runDir)) return

  // The bot is never left without a session.json: if cp or mv fails, the pin
  // stays, and the next launch could not take the conversation just left by way
  // of --continue. The marker only replaces the pin, in one rename, at the end.
  const markerTemp = `${pin}.tmp-${process.pid}`
  const previousTemp = `${previous}.tmp-${process.pid}`
  try {
    writeFileSync(markerTemp, JSON.stringify({ reset: true, at: new Date().toISOString() }) + '\n', { mode: 0o600 })
    chmodSync(markerTemp, 0o600)
    if (existsSync(pin)) {
      copyFileSync(pin, previousTemp)
      renameSync(previousTemp, previous)
    }
    renameSync(markerTemp, pin)
  } catch (err) {
    for (const leftover of [markerTemp, previousTemp]) {
      try { rmSync(leftover, { force: true }) } catch {}
    }
    throw err
  }
}

/**
 * The conversation /continue would pick up: the most recently used one in the
 * folder of the bot's current project, other than the pinned one (after a reset
 * there is none to leave out). Reads only.
 */
export function findContinuation(botName: string, config: BotConfig, sentinelDir = SENTINEL_DIR, claudeDir?: string): {
  folder: string
  found?: { sessionId: string; transcriptPath: string; lastUsedAt: number }
} {
  const { folder } = resolveProject(botName, config, sentinelDir)
  const sessions = resolve(projectSessionsDir(folder, claudeDir))
  const current = readSessionPin(runDirFor(botName, sentinelDir))?.sessionId
  let names: string[]
  try { names = readdirSync(sessions) } catch { return { folder } }

  let best: { sessionId: string; transcriptPath: string; lastUsedAt: number } | undefined
  for (const name of names) {
    const sessionId = name.slice(0, -'.jsonl'.length)
    if (!name.endsWith('.jsonl') || !UUID_RE.test(sessionId) || sessionId === current) continue
    const transcriptPath = join(sessions, name)
    let info
    try { info = lstatSync(transcriptPath) } catch { continue }
    if (!info.isFile() || info.size === 0) continue
    const lastUsedAt = info.mtimeMs
    if (!best || lastUsedAt > best.lastUsedAt || (lastUsedAt === best.lastUsedAt && sessionId > best.sessionId)) {
      best = { sessionId, transcriptPath, lastUsedAt }
    }
  }
  return { folder, found: best }
}

export type ContinueResult =
  | { ok: true; sessionId: string; lastUsedAt: number; folder: string }
  | { ok: false; reason: 'none' | 'files'; folder: string }

/**
 * Pins the conversation findContinuation names, so the next launch resumes it.
 * The pin it replaces is kept as session.json.previous, with the same care as in
 * resetConversation. Only for a bot with no live session.
 */
export function continueConversation(botName: string, config: BotConfig, sentinelDir = SENTINEL_DIR, claudeDir?: string, now = Date.now()): ContinueResult {
  const { folder, found } = findContinuation(botName, config, sentinelDir, claudeDir)
  if (!found) return { ok: false, reason: 'none', folder }

  const runDir = runDirFor(botName, sentinelDir)
  const pin = join(runDir, 'session.json')
  const previous = join(runDir, 'session.json.previous')
  const nextTemp = `${pin}.tmp-${process.pid}`
  const previousTemp = `${previous}.tmp-${process.pid}`
  try {
    ensurePrivateDir(join(sentinelDir, 'run'))
    ensurePrivateDir(runDir)
    const next = { session_id: found.sessionId, transcript_path: found.transcriptPath, cwd: folder, source: 'continue', at: new Date(now).toISOString() }
    writeFileSync(nextTemp, JSON.stringify(next) + '\n', { mode: 0o600 })
    chmodSync(nextTemp, 0o600)
    if (existsSync(pin) && !isResetMarker(runDir)) {
      copyFileSync(pin, previousTemp)
      renameSync(previousTemp, previous)
    }
    renameSync(nextTemp, pin)
  } catch (err: any) {
    for (const leftover of [nextTemp, previousTemp]) {
      try { rmSync(leftover, { force: true }) } catch {}
    }
    log(`[${botName}] Could not continue another conversation: ${err.message}`)
    return { ok: false, reason: 'files', folder }
  }
  return { ok: true, sessionId: found.sessionId, lastUsedAt: found.lastUsedAt, folder }
}

/**
 * Which conversation the next session picks up. Once a bot has a pin file,
 * --continue is never used again: it takes whatever conversation is newest in the
 * project folder, which may be the one the owner just left. It remains for a bot
 * that has not been pinned yet.
 */
export function chooseResume(i: {
  pinFileExists: boolean
  pin: SessionPin | null
  transcriptExists: boolean
  projectHasSessions: boolean
  reset?: boolean  // The pin file is a reset marker
  sameFolder?: boolean  // The pin's folder is the one this launch runs in (default: yes)
  expired?: boolean  // The conversation is older than the bot's limit
  namedProject?: boolean  // A project other than the default: its folder holds conversations of the owner's own, so never --continue
  taken?: boolean  // The bot is on a take: never fresh when its copy cannot be opened, and a fresh pin is forked from the original
}): ResumeMode {
  // A pin that says `take` is the owner's own session id: only a fork of it may be opened, and only for a bot on a take.
  if (i.pin?.source === 'take' && !i.taken) i = { ...i, pin: null }
  if (!i.pinFileExists) return { kind: i.projectHasSessions && !i.namedProject ? 'continue' : 'fresh' }
  if (i.reset) return { kind: 'fresh', why: 'reset' }
  if (!i.pin || !i.transcriptExists) return { kind: 'fresh' }
  if (i.sameFolder === false) return { kind: 'fresh', why: 'folder' }
  if (i.expired) return { kind: 'fresh', why: 'expired' }
  return i.pin.source === 'take' && i.taken ? { kind: 'pinned', sessionId: i.pin.sessionId, fork: true } : { kind: 'pinned', sessionId: i.pin.sessionId }
}

/** What the next message does about the conversation of the bot's current project, by the rule the launch uses. */
export function nextConversationText(botName: string, config: BotConfig, sentinelDir = SENTINEL_DIR, claudeDir?: string, where = ' there'): string {
  const now = resolveProject(botName, config, sentinelDir)
  const state = conversationState(runDirFor(botName, sentinelDir), {
    folder: now.folder, hours: config.new_conversation_after_hours, named: now.named, taken: !!now.taken,
  })
  const continues = state === 'pinned' || (state === 'none' && !now.named && hasResumableSession(now.folder, claudeDir))
  return continues ? `Your next message continues its conversation${where}.` : `Your next message starts a new conversation${where}.`
}

// A pin that failed to resume is set aside, not lost: the cause may be passing.
export const REJECTED_PIN = 'session.json.rejected'
