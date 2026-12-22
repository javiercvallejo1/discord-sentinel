// What Claude Code's transcript files say: the last turn, activity and failures.

import { readFileSync, openSync, closeSync, fstatSync, readSync } from 'fs'
import { FAILURE_TYPES } from '../claude/settings.ts'
import { IDLE_TRANSCRIPT_SLACK_MS, type TickInput } from '../tick.ts'

// How much of a transcript's end is read, in turn, to find its newest turn
export const TRANSCRIPT_TAIL_WINDOWS = [65_536, 524_288, 4_194_304] as const

// ── What a transcript says about the conversation ─────────────────────────────
export interface TranscriptFacts {
  context?: number  // Tokens in the conversation now
  compaction?: { at: number; pre?: number; post?: number }  // The newest one
}

/**
 * The context size, from the newest assistant usage or from a newer compaction,
 * and the newest compaction. Read from the end in growing windows.
 */
export function transcriptFacts(path: string): TranscriptFacts {
  let facts: TranscriptFacts = {}
  try {
    const fd = openSync(path, 'r')
    try {
      const { size } = fstatSync(fd)
      for (const window of TRANSCRIPT_TAIL_WINDOWS) {
        const start = Math.max(0, size - window)
        const tail = Buffer.alloc(size - start)
        const read = readSync(fd, tail, 0, tail.length, start)
        const lines = tail.toString('utf8', 0, read).split('\n')
        if (start > 0) lines.shift()  // The read began inside it
        facts = factsFrom(lines)
        if ((facts.context !== undefined && facts.compaction) || start === 0) break
      }
    } finally {
      closeSync(fd)
    }
  } catch {}
  return facts
}

/** Newest line first; the order in the file says which of usage and compaction is newer. */
function factsFrom(lines: string[]): TranscriptFacts {
  const facts: TranscriptFacts = {}
  const count = (v: unknown) => typeof v === 'number' && v > 0 ? v : undefined
  for (let i = lines.length - 1; i >= 0 && !(facts.context !== undefined && facts.compaction); i--) {
    let record: any
    try { record = JSON.parse(lines[i]) } catch { continue }
    if (record?.type === 'system' && record.subtype === 'compact_boundary') {
      const at = Date.parse(record.timestamp)
      if (facts.compaction || Number.isNaN(at)) continue
      facts.compaction = { at, pre: count(record.compactMetadata?.preTokens), post: count(record.compactMetadata?.postTokens) }
      facts.context ??= facts.compaction.post
    } else if (record?.type === 'assistant' && record.isSidechain !== true && facts.context === undefined && !facts.compaction) {
      const usage = record.message?.usage
      const sum = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
        .reduce((total, name) => total + (count(usage?.[name]) ?? 0), 0)
      if (sum > 0) facts.context = sum
    }
  }
  return facts
}

// ── The goal a session is working towards ────────────────────────────────────
export interface GoalFacts {
  state: 'active' | 'met' | 'cleared'
  at: number
  condition?: string
  iterations?: number
  reason?: string
  paused?: true  // Claude Code stopped the goal's loop until the next message
}

/** The last answer per transcript, and the file time and size it was for. */
const goalMemo = new Map<string, { mtime: number; size: number; goal: GoalFacts | undefined }>()

/**
 * The newest goal record, read from the end in growing windows. The record that
 * clears a goal and some judgements say no condition: an earlier record of the
 * same goal does.
 */
export function goalFacts(path: string): GoalFacts | undefined {
  try {
    const fd = openSync(path, 'r')
    try {
      const { size, mtimeMs: mtime } = fstatSync(fd)
      const known = goalMemo.get(path)
      if (known && known.mtime === mtime && known.size === size) return known.goal && { ...known.goal }
      let goal: GoalFacts | undefined
      for (const window of TRANSCRIPT_TAIL_WINDOWS) {
        const start = Math.max(0, size - window)
        const tail = Buffer.alloc(size - start)
        const read = readSync(fd, tail, 0, tail.length, start)
        const lines = tail.toString('utf8', 0, read).split('\n')
        if (start > 0) lines.shift()  // The read began inside it
        const found = goalFrom(lines)
        goal = found.goal
        if (found.complete || start === 0) break
      }
      goalMemo.set(path, { mtime, size, goal })
      return goal && { ...goal }
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/** `complete` says that reading further back could not add anything. */
function goalFrom(lines: string[]): { goal?: GoalFacts; complete: boolean } {
  let goal: GoalFacts | undefined
  let paused = false  // Said after the newest goal record, going by the order in the file
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"goal_status"') && !(!goal && lines[i].includes('Goal paused'))) continue
    let record: any
    try { record = JSON.parse(lines[i]) } catch { continue }
    if (!goal && record?.type === 'system' && record.subtype === 'informational' && String(record.content).startsWith('Goal paused')) paused = true
    const status = record?.type === 'attachment' ? record.attachment : undefined
    if (status?.type !== 'goal_status' || typeof status.met !== 'boolean') continue
    const condition = typeof status.condition === 'string' && status.condition ? status.condition : undefined
    if (!goal) {
      const at = Date.parse(record.timestamp)
      if (Number.isNaN(at)) continue
      goal = { state: !status.met ? 'active' : status.sentinel === true ? 'cleared' : 'met', at }
      if (paused && goal.state === 'active') goal.paused = true
      if (typeof status.iterations === 'number') goal.iterations = status.iterations
      if (typeof status.reason === 'string') goal.reason = status.reason
    } else if (status.met) {
      return { goal, complete: true }  // An earlier goal ends here
    }
    if (condition) return { goal: { ...goal, condition }, complete: true }
    if (status.sentinel === true && !status.met) return { goal, complete: true }  // Where it was set
  }
  return { goal, complete: false }
}

/** The last answer per transcript, and the file time and stop it was for. */
const transcriptActivityMemo = new Map<string, { mtime: number; since: number; at: number }>()

/**
 * When a transcript last showed activity. Claude Code appends records to an idle
 * conversation long after its last turn: housekeeping lines with no timestamp, and
 * when it compacts the conversation, a summary and attachments that have one. So a
 * file written after `since` is judged by its newest turn record, an `assistant` or
 * `user` record that is not a compaction summary or left by a typed /compact (or, with a goal, the feedback of its check), read from the end in growing
 * windows. A turn always writes a `user` record as it starts. Whenever that cannot
 * be told, it is the file time: a working session must never be taken for an idle one.
 */
export function transcriptActivityAt(path: string, mtime: number | undefined, since: number | undefined): number | undefined {
  if (mtime === undefined) return undefined
  if (since === undefined || mtime <= since + IDLE_TRANSCRIPT_SLACK_MS) return mtime
  const known = transcriptActivityMemo.get(path)
  if (known && known.mtime === mtime && known.since === since) return known.at
  const at = newestTurnAt(path, mtime, since)
  if (at === undefined) return mtime  // Not kept: the next read may work
  transcriptActivityMemo.set(path, { mtime, since, at })
  return at
}

/** The time `transcriptActivityAt` gives, or undefined when the file could not be read. */
function newestTurnAt(path: string, mtime: number, since: number): number | undefined {
  try {
    const fd = openSync(path, 'r')
    try {
      const { size } = fstatSync(fd)
      for (const window of TRANSCRIPT_TAIL_WINDOWS) {
        const start = Math.max(0, size - window)
        const tail = Buffer.alloc(size - start)
        const read = readSync(fd, tail, 0, tail.length, start)
        const lines = tail.toString('utf8', 0, read).split('\n')
        if (start > 0) lines.shift()  // The read began inside it
        let newestTurn: number | undefined
        let oldest: number | undefined
        let goalSet: boolean | undefined  // Asked only when a feedback record turns up
        for (const line of lines) {
          if (!line) continue
          const record = JSON.parse(line)
          const timestamp = record?.timestamp
          const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
          if (Number.isNaN(at)) continue
          if (oldest === undefined || at < oldest) oldest = at
          const turn = record.type === 'assistant' || (record.type === 'user' && record.isCompactSummary !== true && !fromCompacting(record) &&
            !(isStopFeedback(record) && (goalSet ??= goalFacts(path)?.state === 'active')))
          if (turn && (newestTurn === undefined || at > newestTurn)) newestTurn = at
        }
        // Everything before a record from the stop or earlier is older still.
        const decided = newestTurn !== undefined || (oldest !== undefined && (oldest <= since || start === 0))
        if (decided) return Math.min(mtime, newestTurn ?? since)
        if (start === 0) break
      }
      return mtime
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/** What a Stop hook told the session. A goal writes one after a turn, and may then stop. */
function isStopFeedback(record: any): boolean {
  const content = record.message?.content
  return record.isMeta === true && typeof content === 'string' && content.startsWith('Stop hook feedback:')
}

/** The records a typed /compact leaves beside its summary. They start no turn. */
function fromCompacting(record: any): boolean {
  const content = record.message?.content
  return typeof content === 'string' && (content.startsWith('<local-command-') || content.startsWith('<command-name>/compact</command-name>'))
}

/** The failure the session's StopFailure hook recorded, if it is one we know. */
export function readFailure(path: string, at: number): TickInput['failure'] {
  try {
    const type = JSON.parse(readFileSync(path, 'utf8'))?.error_type
    return (FAILURE_TYPES as readonly string[]).includes(type) ? { type, at } : undefined
  } catch {
    return undefined
  }
}
