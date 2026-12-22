// A bot's notes: reading them, when they are due, and delivering them.

import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
  lstatSync,
  rmSync,
  renameSync,
  join,
} from './external.ts'
import { mtimeOf } from './claude/transcript.ts'
import { type TypeResult, NOTE_LINE } from './claude/typing.ts'
import { type NotesWake, buildNotesWakeFile } from './claude/wake-text.ts'
import { activityOf } from './commands.ts'
import { listsScreen } from './locks.ts'
import { log, DAY_MS } from './log.ts'
import { renderMessage } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import { SENTINEL_DIR, runDirFor, writePrivateFile } from './paths.ts'
import type { BotState } from './state.ts'
import {
  NOTE_TYPE_RETRY_MS,
  type TickInput,
  NOTE_RECEIPT_MS,
  lastTurnFailed,
  SETTINGS_IDLE_MS,
} from './tick.ts'
import { lostNoteWake } from './wake.ts'

// ── Notes ──────────────────────────────────────────────────────────────────────
// run/<bot>/notes/<id>.json, written by the `note` script. A note is pending
// while its file is there, and due once its time has come. Reading them changes
// nothing on disk.

export interface Note {
  id: string
  due: number  // Epoch ms
  created: number  // Epoch ms
  from: 'bot' | 'local'
  origin: string
  text: string
  every?: string  // It repeats: "day HH:MM" or "weekday HH:MM", local time
}

const NOTE_EVERY_RE = /^(day|weekday) ([01][0-9]|2[0-3]):([0-5][0-9])$/

/**
 * The first time after `now` that `every` names, by the local clock, so that 08:00
 * stays 08:00 over a change to or from summer time. A time that the change skips is
 * left out that day, as in note.sh.
 */
export function nextRepeat(every: string, now: number): number {
  const [, which, hour, minute] = every.match(NOTE_EVERY_RE)!
  const h = Number(hour)
  const m = Number(minute)
  const today = new Date(now)
  for (let ahead = 0; ahead <= 8; ahead++) {
    const at = new Date(today.getFullYear(), today.getMonth(), today.getDate() + ahead, h, m)
    if (at.getTime() <= now || at.getHours() !== h || at.getMinutes() !== m) continue
    if (which === 'weekday' && (at.getDay() === 0 || at.getDay() === 6)) continue
    return at.getTime()
  }
  throw new Error(`no next time for "${every}"`)
}

const NOTE_FILE_RE = /^([0-9]{13}-[0-9a-f]{8})\.json$/
const NOTE_KEYS = 'created,due,from,id,origin,text'
const NOTE_ORIGIN_RE = /^[A-Za-z0-9._ -]{0,40}$/
const NOTE_TEXT_MAX = 2000  // Code points, after cleaning
const NOTE_FILE_MAX = 64 * 1024  // Far more than a full note takes
export const NOTE_PREVIEW = 80

export const notesDirFor = (botName: string, sentinelDir = SENTINEL_DIR) => join(runDirFor(botName, sentinelDir), 'notes')

function cleanNoteText(text: string): string {
  return text.replace(/\r\n|[\r\u2028\u2029]/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim()
}

// The rules here and in the scripts' reading of a note (note.sh, doctor.sh) are the same.
const NOTE_TIME_MAX = 253_402_300_799_999  // The last millisecond of the year 9999
const NOTE_SET_ASIDE_RE = /^[0-9]{13}-[0-9a-f]{8}\.json\.failed$/
const isNoteTime = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= NOTE_TIME_MAX

/** The note in a file, or why it is not one. */
function readNoteFile(path: string, id: string): Note | string {
  let raw: any
  try {
    const info = lstatSync(path)
    if (!info.isFile()) return 'not a regular file'
    if (info.size > NOTE_FILE_MAX) return 'too big'
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return 'not readable JSON'
  }
  if (!raw || typeof raw !== 'object' || Object.keys(raw).filter(k => k !== 'every').sort().join() !== NOTE_KEYS) {
    return 'not an object with the keys of a note'
  }
  const repeats = 'every' in raw
  if (repeats && !(typeof raw.every === 'string' && NOTE_EVERY_RE.test(raw.every))) return '"every" is not "day HH:MM" or "weekday HH:MM"'
  if (raw.id !== id) return 'its id is not the one in its name'
  if (!isNoteTime(raw.due) || !isNoteTime(raw.created)) return 'a time is not a whole number of milliseconds'
  if (raw.from !== 'bot' && raw.from !== 'local') return '"from" is neither "bot" nor "local"'
  if (typeof raw.text !== 'string') return 'its text is not text'
  const text = cleanNoteText(raw.text)
  if (!text) return 'its text is empty'
  if (Array.from(text).length > NOTE_TEXT_MAX) return 'its text is too long'
  if (typeof raw.origin !== 'string') return 'its origin is not text'
  const origin = NOTE_ORIGIN_RE.test(raw.origin) ? raw.origin : ''
  return { id, due: raw.due, created: raw.created, from: raw.from, origin, text, ...(repeats && { every: raw.every }) }
}

/** The pending notes, soonest first, and the files in the directory that are not notes. */
export function readNotes(botName: string, sentinelDir = SENTINEL_DIR): { notes: Note[]; bad: { name: string; why: string }[] } {
  const dir = notesDirFor(botName, sentinelDir)
  const notes: Note[] = []
  const bad: { name: string; why: string }[] = []
  let names: string[]
  try { names = readdirSync(dir) } catch { return { notes, bad } }
  for (const name of names.sort()) {
    // A note being written, or one set aside after failed wakes.
    if (name.startsWith('.') || NOTE_SET_ASIDE_RE.test(name)) continue
    const id = name.match(NOTE_FILE_RE)?.[1]
    const read = id ? readNoteFile(join(dir, name), id) : 'not a note file name'
    if (typeof read === 'string') bad.push({ name, why: read })
    else notes.push(read)
  }
  notes.sort((a, b) => a.due - b.due || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { notes, bad }
}

export function noteSource(note: Note, own: string): string {
  if (note.from === 'bot') return own
  return note.origin ? `this computer (${note.origin})` : 'this computer'
}

/** What a wake for these notes is for, in its notices. */
export function noteWhat(notes: Note[]): string {
  if (notes.length > 1) return `${notes.length} notes`
  return notes[0]?.from === 'bot' ? 'a follow-up it set' : 'a note left on this computer'
}

/** A due time as the owner reads it, in the daemon's local time. */
export function noteDueText(due: number, now: number): string {
  if (due <= now) return 'now'
  const two = (n: number) => String(n).padStart(2, '0')
  const day = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
  const at = new Date(due)
  const today = new Date(now)
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1)
  const name = day(at) === day(today) ? 'today' : day(at) === day(tomorrow) ? 'tomorrow' : day(at)
  return `${name} ${two(at.getHours())}:${two(at.getMinutes())}`
}

const DISCORD_MESSAGE_MAX = 2000

export const repeatText = (note: Note) => note.every ? `, every ${note.every.split(' ')[0]}` : ''

/** The answer to /notes: one message, or more when Discord would refuse it as too long. */
export function notesList(label: string, notes: Note[], now = Date.now()): string[] {
  if (!notes.length) return [renderMessage('notes_none', { label })]
  const lines = notes.slice(0, 20).map(note => {
    const preview = Array.from(note.text).slice(0, NOTE_PREVIEW).join('').replaceAll('\n', ' ')
    return `• ${noteDueText(note.due, now)}${repeatText(note)} — ${noteSource(note, 'its own follow-up')} — ${preview}`
  })
  const parts = [renderMessage('notes_list', { label, n: String(notes.length) })]
  for (const line of lines) {
    const joined = `${parts.at(-1)}\n${line}`
    if (joined.length <= DISCORD_MESSAGE_MAX) parts[parts.length - 1] = joined
    else parts.push(line)
  }
  return parts
}

/** Remove every pending note. Returns how many are gone. */
export function clearNotes(botName: string): number {
  let removed = 0
  for (const { id } of readNotes(botName).notes) {
    try {
      unlinkSync(join(notesDirFor(botName), `${id}.json`))
      removed++
    } catch (err: any) {
      log(`[${botName}] Could not remove note ${id}: ${err.message}`)
    }
  }
  return removed
}

const loggedBadNotes = new Set<string>()

/** The pending notes, saying once per start what in the directory is not one. */
export function pendingNotes(botName: string): Note[] {
  const { notes, bad } = readNotes(botName)
  for (const { name, why } of bad) {
    const key = `${botName}/${name}`
    if (loggedBadNotes.has(key)) continue
    loggedBadNotes.add(key)
    log(`[${botName}] Ignoring ${name} in notes: ${why}`)
  }
  return notes
}

const NOTES_PER_WAKE = 10
// Claude Code may cut a very long hook output down to a preview, and the wake file is one.
const NOTES_TEXT_PER_WAKE = 6000  // Code points; a single note is never longer
export const NOTE_ATTEMPTS = 3
const NOTE_WAKE_SPACING_MS = 60_000
// Longer after one that did not get through: a usage limit or a sign-in problem
// must not set a note aside within minutes.
export const NOTE_RETRY_AFTER_MS = 900_000
const NOTE_WAKES_PER_HOUR = 6
const NOTE_WAKES_PER_DAY = 24
export const HOUR_MS = 60 * 60_000

/** The notes one wake carries: the due ones in order, up to either limit, and always one. */
export function notesForOneWake(due: Note[]): Note[] {
  let total = 0
  let count = 0
  for (const { text } of due.slice(0, NOTES_PER_WAKE)) {
    total += Array.from(text).length
    if (count && total > NOTES_TEXT_PER_WAKE) break
    count++
  }
  return due.slice(0, count)
}

/** Whether the limits allow a note wake now. Every wake reads the whole conversation again. */
export function noteGate(starts: number[], now: number, retryAt = 0): 'open' | 'too-soon' | 'limit' {
  const within = (ms: number) => starts.filter(at => now - at < ms).length
  if (within(HOUR_MS) >= NOTE_WAKES_PER_HOUR || within(DAY_MS) >= NOTE_WAKES_PER_DAY) return 'limit'
  return now < retryAt || within(NOTE_WAKE_SPACING_MS) ? 'too-soon' : 'open'
}

/**
 * A repeating note is done with, delivered or given up: move it to its next time, in
 * one step, keeping the rest. Returns it, or nothing when it does not repeat (or is
 * gone: cancelled meanwhile). A rewrite that fails keeps the file as it is, and
 * noteNext keeps it from being delivered again before that time.
 */
export function rearmNote(botName: string, state: BotState, id: string): Note | undefined {
  const dir = notesDirFor(botName)
  const path = join(dir, `${id}.json`)
  const note = readNoteFile(path, id)  // As it is now, not as it was delivered
  if (typeof note === 'string' || !note.every) return
  const due = nextRepeat(note.every, Date.now())
  state.noteAttempts?.delete(id)
  state.noteByKill?.delete(id)
  const temp = join(dir, `.tmp-${id}`)  // A dot name is not taken for a note
  try {
    writeFileSync(temp, `${JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), due })}\n`, { mode: 0o600 })
    renameSync(temp, path)
    state.noteNext?.delete(id)
  } catch (err: any) {
    log(`[${botName}] Could not set the next time of note ${id}: ${err.message}`)
    state.noteNext ??= new Map()
    state.noteNext.set(id, due)
    try { rmSync(temp, { force: true }) } catch {}
  }
  return { ...note, due }
}

/** A turn of the session that received them ended cleanly: they are done with. */
export function deleteDeliveredNotes(botName: string, state: BotState) {
  for (const { id } of state.noteLaunch?.notes ?? []) {
    state.noteAttempts?.delete(id)
    if (rearmNote(botName, state, id)) continue
    try {
      rmSync(join(notesDirFor(botName), `${id}.json`), { force: true })
    } catch (err: any) {
      log(`[${botName}] Could not delete note ${id}: ${err.message}`)
    }
  }
  for (const { id } of state.noteLaunch?.notes ?? []) state.noteByKill?.delete(id)
  state.noteLaunch = undefined
  state.noteReceiptAt = undefined
  state.noteRetryAt = undefined  // This one got through
}

/** An awake bot's note: leave it in note.txt and type the line that asks for it. */
export async function deliverByTyping(botName: string, state: BotState, io: MonitorIO, wake: NotesWake) {
  const runDir = runDirFor(botName)
  const file = join(runDir, 'note.txt')
  let result: TypeResult = 'not-now'
  try {
    rmSync(join(runDir, 'note.taken'), { force: true })  // A receipt is only for what is typed now
    writePrivateFile(file, buildNotesWakeFile(wake))
    const id = io.listScreenIds()?.find(id => listsScreen([id], botName))
    if (id) result = await io.typeLine!(id, NOTE_LINE)
  } catch (err: any) {
    log(`[${botName}] Could not type a note's line: ${err.message}`)
  }
  const now = Date.now()
  if (result === 'sent') {
    state.typedNote = { wake, at: now }
    state.noteTypeRetryAt = undefined
    state.noteTypeBlockedSince = undefined
    // Counted as a wake: the same limits hold.
    state.noteWakes = [...(state.noteWakes ?? []).filter(at => now - at < DAY_MS), now]
    log(`[${botName}] ${wake.notes.length} note(s) due — typed into the session`)
    return
  }
  rmSync(file, { force: true })
  state.noteTypeRetryAt = now + NOTE_TYPE_RETRY_MS
  state.noteTypeBlockedSince ??= now
}

/**
 * Follow a typed note: the hook's receipt (note.taken), or none in time; then
 * delete the notes once a turn that had them is over.
 */
export function settleTypedNote(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, i: TickInput) {
  const typed = state.typedNote
  if (typed) {
    const receipt = mtimeOf(join(runDirFor(botName), 'note.taken'))
    if (receipt !== undefined) {
      state.noteLaunch = typed.wake
      state.noteReceiptAt = receipt
      state.typedNote = undefined
    } else if (i.sessionActive && i.now - typed.at >= NOTE_RECEIPT_MS) {
      state.typedNote = undefined
      rmSync(join(runDirFor(botName), 'note.txt'), { force: true })
      state.noteByKill ??= new Set()
      for (const { id } of typed.wake.notes) state.noteByKill.add(id)
      lostNoteWake(botName, state, io, typed.wake)
    }
  }
  // The turn that took the note may go on, or another may start with it: so not
  // only a newer turn-ended, but a bot that has stopped working.
  const { noteReceiptAt: at } = state
  if (at === undefined || !state.noteLaunch || i.turnEndedAt === undefined || i.turnEndedAt <= at || lastTurnFailed(i)) return
  if (!i.sessionActive || (activityOf(i) !== 'working' && i.now - i.turnEndedAt >= SETTINGS_IDLE_MS)) {
    deleteDeliveredNotes(botName, state)
  }
}
