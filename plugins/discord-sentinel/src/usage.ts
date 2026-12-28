// What the bots' sessions used, in tokens: a ledger per bot, and the answer to /usage.

import { closeSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'fs'
import { join } from 'path'
import { readSessionPin } from './claude/conversation.ts'
import { TRANSCRIPT_TAIL_WINDOWS } from './claude/transcript.ts'
import { log } from './log.ts'
import { renderMessage } from './messages.ts'
import { ensurePrivateDir, runDirFor, SENTINEL_DIR, writePrivateFile } from './paths.ts'
import { bots } from './state.ts'

const EVERY_MS = 30_000
const KEEP_DAYS = 35
const START_SLACK_MS = 5_000
const KEEP_IDS = 500
const MAX_HELPER_DEPTH = 4
const MAX_HELPER_FILES = 500
const READ_SLICE = 8 * 1024 * 1024
const ANSWER_LIMIT = 1900  // Discord cuts a message at 2000

interface Day { o: number; n: number; r: number }  // Written, new, re-read
interface FileMark { offset: number; size: number; ino: number; seen: number; main?: true }
export interface Ledger {
  version: 1
  since: number  // When counting began
  ids: string[]  // The newest messages counted, for the records of one that come in a later read
  days: Record<string, Day>
  files: Record<string, FileMark>
}

export interface UsageOptions {
  now?: number
  sentinelDir?: string
  force?: boolean  // Without the 30 second wait
}

const failed = new Set<string>()

const pad = (value: number) => String(value).padStart(2, '0')
const dayKey = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
const ledgerPath = (botName: string, sentinelDir: string) => join(runDirFor(botName, sentinelDir), 'usage.json')
const freshLedger = (now: number): Ledger => ({ version: 1, since: now, ids: [], days: {}, files: {} })

/** The bot's ledger; a missing or broken file is a new one. */
export function readUsageLedger(botName: string, sentinelDir = SENTINEL_DIR, now = Date.now()): Ledger {
  try {
    const raw = JSON.parse(readFileSync(ledgerPath(botName, sentinelDir), 'utf8'))
    const ok = raw?.version === 1 && Number.isFinite(raw.since) && Array.isArray(raw.ids) &&
      raw.days && typeof raw.days === 'object' && raw.files && typeof raw.files === 'object'
    return ok ? raw : freshLedger(now)
  } catch {
    return freshLedger(now)
  }
}

/**
 * Add what the bot's session has used since the last look: its pinned
 * conversation, the ones it followed, and their helpers. Never throws.
 */
export function trackUsage(botName: string, state: { sessionStartedAt?: number; usageAt?: number }, opts: UsageOptions = {}) {
  const now = opts.now ?? Date.now()
  if (!opts.force && now - (state.usageAt ?? -Infinity) < EVERY_MS) return
  state.usageAt = now
  try {
    countUsage(botName, state.sessionStartedAt, now, opts.sentinelDir ?? SENTINEL_DIR)
  } catch (err: any) {
    if (!failed.has(botName)) {
      failed.add(botName)
      log(`[${botName}] Counting tokens failed (not logged again): ${err.message}`)
    }
  }
}

function countUsage(botName: string, startedAt: number | undefined, now: number, sentinelDir: string) {
  const ledger = readUsageLedger(botName, sentinelDir, now)
  const cutoff = (startedAt ?? now) - START_SLACK_MS
  const followed = new Set<string>()
  const pinned = readSessionPin(runDirFor(botName, sentinelDir))?.transcriptPath
  if (pinned) followed.add(pinned)
  // A conversation the pin has left may still have been written to since the last look.
  const since = startedAt ?? now - 6 * 3_600_000
  for (const [path, mark] of Object.entries(ledger.files)) if (mark.main && mark.seen >= since - START_SLACK_MS) followed.add(path)

  let dirty = false
  const seenIds = new Set(ledger.ids)
  for (const main of followed) {
    for (const [path, isMain] of [[main, true] as const, ...helperFiles(main).map(p => [p, false] as const)]) {
      dirty = readFile(ledger, seenIds, path, isMain, cutoff, now) || dirty
    }
  }
  const oldest = dayKey(now - KEEP_DAYS * 86_400_000)
  for (const key of Object.keys(ledger.days)) if (key < oldest) { delete ledger.days[key]; dirty = true }
  for (const [path, mark] of Object.entries(ledger.files)) {
    if (mark.seen < now - KEEP_DAYS * 86_400_000) { delete ledger.files[path]; dirty = true }
  }
  if (!dirty) return
  ledger.ids = ledger.ids.slice(-KEEP_IDS)
  ensurePrivateDir(join(sentinelDir, 'run'))
  ensurePrivateDir(runDirFor(botName, sentinelDir))
  writePrivateFile(ledgerPath(botName, sentinelDir), JSON.stringify(ledger))
}

/** The transcripts of the helpers a conversation started, wherever below its folder they are. */
function helperFiles(transcriptPath: string): string[] {
  const found: string[] = []
  const walk = (dir: string, depth: number) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (found.length >= MAX_HELPER_FILES) return
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (depth < MAX_HELPER_DEPTH) walk(path, depth + 1) }
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) found.push(path)
    }
  }
  if (transcriptPath.endsWith('.jsonl')) walk(join(transcriptPath.slice(0, -'.jsonl'.length), 'subagents'), 1)
  return found
}

/** Read what is new in one file into the ledger. True when the ledger changed. */
function readFile(ledger: Ledger, seenIds: Set<string>, path: string, main: boolean, cutoff: number, now: number): boolean {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return false }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return false
    const mark = ledger.files[path]
    const known = mark && mark.ino === info.ino && info.size >= mark.offset
    // Nothing in a file last written before the session began is this session's.
    if (!known && info.mtimeMs < cutoff) return false
    if (known && info.size === mark.offset) return false
    let offset: number
    if (known) offset = readForward(fd, info.size, mark.offset, line => take(ledger, seenIds, line, cutoff))
    else offset = readBack(fd, info.size, cutoff, line => take(ledger, seenIds, line, cutoff))
    ledger.files[path] = { offset, size: info.size, ino: info.ino, seen: now, ...(main || mark?.main ? { main: true as const } : {}) }
    return true
  } finally {
    closeSync(fd)
  }
}

/** Every complete line from `from` on; where reading stopped. */
function readForward(fd: number, size: number, from: number, each: (line: string) => void): number {
  let offset = from
  let length = READ_SLICE
  while (offset < size) {
    const buffer = Buffer.alloc(Math.min(length, size - offset))
    const read = readSync(fd, buffer, 0, buffer.length, offset)
    const end = buffer.subarray(0, read).lastIndexOf(0x0a)
    if (end < 0) {
      if (offset + read >= size) break  // The rest is half a line
      length *= 2  // One line longer than the slice
      continue
    }
    for (const line of buffer.toString('utf8', 0, end).split('\n')) each(line)
    offset += end + 1
  }
  return offset
}

/**
 * A file seen for the first time: its end, in growing windows, until one holds a
 * record from before `cutoff` (or the start). Where reading stopped.
 */
function readBack(fd: number, size: number, cutoff: number, each: (line: string) => void): number {
  const windows: number[] = [...TRANSCRIPT_TAIL_WINDOWS]
  while (windows[windows.length - 1] < size) windows.push(windows[windows.length - 1] * 2)
  for (const window of windows) {
    const start = Math.max(0, size - window)
    const buffer = Buffer.alloc(size - start)
    const read = readSync(fd, buffer, 0, buffer.length, start)
    const end = buffer.subarray(0, read).lastIndexOf(0x0a)
    const lines = buffer.toString('utf8', 0, Math.max(end, 0)).split('\n')
    if (start > 0) lines.shift()  // The read began inside it
    const reachedBefore = start === 0 || lines.some(line => { const at = timestampOf(line); return at !== undefined && at < cutoff })
    if (!reachedBefore) continue
    if (end >= 0) for (const line of lines) each(line)
    return end >= 0 ? start + end + 1 : start
  }
  return 0
}

function timestampOf(line: string): number | undefined {
  const match = /"timestamp":"([^"]+)"/.exec(line)
  const at = match ? Date.parse(match[1]) : NaN
  return Number.isNaN(at) ? undefined : at
}

/** Count one line, if it is the usage of a message not counted yet and from this session. */
function take(ledger: Ledger, seenIds: Set<string>, line: string, cutoff: number) {
  if (!line.includes('"usage"')) return
  let record: any
  try { record = JSON.parse(line) } catch { return }
  const id = record?.message?.id
  const usage = record?.message?.usage
  const at = typeof record?.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
  if (typeof id !== 'string' || !usage || typeof usage !== 'object' || Number.isNaN(at) || at < cutoff || seenIds.has(id)) return
  seenIds.add(id)
  ledger.ids.push(id)
  const count = (name: string) => typeof usage[name] === 'number' && usage[name] > 0 ? usage[name] : 0
  const day = (ledger.days[dayKey(at)] ??= { o: 0, n: 0, r: 0 })
  day.o += count('output_tokens')
  day.n += count('input_tokens') + count('cache_creation_input_tokens')
  day.r += count('cache_read_input_tokens')
}

// ── The answer ─────────────────────────────────────────────────────────────────
/** 950, 1.5k, 45k, 1.2M, 88M, 2.3B. */
export function formatTokens(value: number): string {
  const short = (divisor: number, unit: string) => {
    const scaled = value / divisor
    return `${scaled < 10 ? String(Math.round(scaled * 10) / 10) : Math.round(scaled)}${unit}`
  }
  if (value >= 1e9) return short(1e9, 'B')
  if (value >= 1e6) return short(1e6, 'M')
  if (value >= 1e3) return short(1e3, 'k')
  return String(value)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A session adopted after a restart can reach back before `since`: the oldest day counted is then earlier. */
function countedFrom(ledger: Ledger): number {
  const oldest = Object.keys(ledger.days).sort()[0]
  const [year, month, day] = oldest ? oldest.split('-').map(Number) : []
  return oldest ? Math.min(ledger.since, new Date(year, month - 1, day).getTime()) : ledger.since
}

/** The answer to /usage, for these bots. */
export function usageAnswerFor(pool: Iterable<[string, { config: { label: string } }]>, opts: UsageOptions = {}): string {
  const now = opts.now ?? Date.now()
  const dir = opts.sentinelDir ?? SENTINEL_DIR
  const week = Array.from({ length: 7 }, (_, i) => dayKey(new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate() - i).getTime()))
  const rows: { label: string; today: Day; week: Day }[] = []
  let since: number | undefined
  for (const [name, { config }] of pool) {
    const ledger = readUsageLedger(name, dir, now)
    if (Object.keys(ledger.files).length + Object.keys(ledger.days).length > 0) since = Math.min(since ?? Infinity, countedFrom(ledger))
    const sum = (keys: string[]): Day => keys.reduce((total, key) => {
      const day = ledger.days[key]
      return day ? { o: total.o + day.o, n: total.n + day.n, r: total.r + day.r } : total
    }, { o: 0, n: 0, r: 0 })
    rows.push({ label: config.label.length > 40 ? `${config.label.slice(0, 39)}…` : config.label, today: sum(week.slice(0, 1)), week: sum(week) })
  }
  if (since === undefined) return renderMessage('usage_none', {})
  const date = new Date(since)
  const header = renderMessage('usage_header', { since: `${date.getDate()} ${MONTHS[date.getMonth()]}` })
  const used = (day: Day) => day.o + day.n + day.r > 0
  const long = (day: Day) => used(day) ? `${formatTokens(day.o)} written, ${formatTokens(day.n)} new, ${formatTokens(day.r)} re-read` : 'none'
  const short = (day: Day) => used(day) ? `${formatTokens(day.o)}/${formatTokens(day.n)}/${formatTokens(day.r)}` : 'none'
  const build = (kind: 'usage_line' | 'usage_line_short', figures: (day: Day) => string, legend: string, count: number) => {
    const lines = rows.slice(0, count).map(row => renderMessage(kind, { label: row.label, today: figures(row.today), week: figures(row.week) }))
    if (count < rows.length) lines.push(renderMessage('usage_more', { count: String(rows.length - count) }))
    return [header, ...lines, renderMessage(legend, {})].join('\n')
  }
  const full = build('usage_line', long, 'usage_legend', rows.length)
  if (full.length <= ANSWER_LIMIT) return full
  for (let count = rows.length; count > 0; count--) {
    const text = build('usage_line_short', short, 'usage_legend_short', count)
    if (text.length <= ANSWER_LIMIT) return text
  }
  return build('usage_line_short', short, 'usage_legend_short', 0)
}

/** The answer to /usage. */
export async function usageAnswer(): Promise<string> {
  return usageAnswerFor(bots)
}
