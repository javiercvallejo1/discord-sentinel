// A bot on a copy of one of the owner's own sessions: what is on disk, and moving into and out of it.

import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, realpathSync } from 'fs'
import { isAbsolute, join } from 'path'
import { log } from './log.ts'
import { type PermissionToken, PERMISSION_TOKENS } from './claude/settings.ts'
import { SENTINEL_DIR, UUID_RE, ensurePrivateDir, runDirFor, writePrivateFile } from './paths.ts'

// run/<bot>/taken.json says the bot is on a take; it is the one thing that does. The bot's
// own session.json, session.json.previous and session.json.rejected are parked, with their file
// times, in run/<bot>/taken/. Taking and returning are a few steps, each a copy, a rename or one
// write, with the one that decides last (taken.json written at the end of a take, removed at the
// end of a return). settleTake finishes or undoes what a crash left half done.

/** The session the bot took: the original, at the owner's desk. */
export interface Taken {
  sessionId: string
  name: string  // Another session's text: data
  cwd: string
  transcriptPath: string
  permissionMode: PermissionToken  // The original's, as this daemon names modes
  at: number
  dialog?: true  // It had a dialog open. Claude Code saves that turn only once it is answered: the copy lacks it
}

/** The copy a bot returned from last, for /take last. */
export interface TakenCopy extends Taken {
  copyId: string
  copyTranscriptPath: string
}

const PARKED = ['session.json', 'session.json.previous', 'session.json.rejected'] as const
const FILE_MAX = 64 * 1024
const NAME_MAX = 200

const takenPath = (runDir: string) => join(runDir, 'taken.json')
const lastPath = (runDir: string) => join(runDir, 'taken.last.json')
const parkDir = (runDir: string) => join(runDir, 'taken')

function readJson(path: string): any {
  try {
    if (statSync(path).size > FILE_MAX) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function validTaken(raw: any): Taken | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { session_id: sessionId, name, cwd, transcript_path: transcriptPath, permission_mode: mode, at } = raw
  if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return null
  if (typeof name !== 'string' || typeof cwd !== 'string' || !isAbsolute(cwd)) return null
  if (typeof transcriptPath !== 'string' || !isAbsolute(transcriptPath)) return null
  if (!(PERMISSION_TOKENS as string[]).includes(mode) || typeof at !== 'number') return null
  return { sessionId, name: Array.from(name).slice(0, NAME_MAX).join(''), cwd, transcriptPath, permissionMode: mode as PermissionToken, at, ...(raw.dialog === true ? { dialog: true as const } : {}) }
}

/** The take this bot is on; null when none, or the file is not one. */
export function readTaken(botName: string, sentinelDir = SENTINEL_DIR): Taken | null {
  return validTaken(readJson(takenPath(runDirFor(botName, sentinelDir))))
}

/** The copy the bot came back from last, if it is recorded and its transcript is still there. */
export function readLastCopy(botName: string, sentinelDir = SENTINEL_DIR): TakenCopy | null {
  const raw = readJson(lastPath(runDirFor(botName, sentinelDir)))
  const taken = validTaken(raw)
  const { copy_id: copyId, copy_transcript_path: copyTranscriptPath } = raw ?? {}
  if (!taken || typeof copyId !== 'string' || !UUID_RE.test(copyId)) return null
  if (typeof copyTranscriptPath !== 'string' || !isAbsolute(copyTranscriptPath) || !existsSync(copyTranscriptPath)) return null
  return { ...taken, copyId, copyTranscriptPath }
}

/** A session's name for a message, a presence or a prompt: one line, no quotes or marks, at most 40 characters. */
export function takenDisplayName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f"`*_~|<>@\\]/g, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(clean).slice(0, 40).join('') || 'unnamed'
}

// ── Pins ───────────────────────────────────────────────────────────────────────
interface RawPin { sessionId: string; transcriptPath: string; cwd?: string; source: string }

function readRawPin(runDir: string): RawPin | null {
  const raw = readJson(join(runDir, 'session.json'))
  if (!raw || typeof raw.session_id !== 'string' || !UUID_RE.test(raw.session_id) || typeof raw.transcript_path !== 'string') return null
  return { sessionId: raw.session_id, transcriptPath: raw.transcript_path, cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined, source: typeof raw.source === 'string' ? raw.source : '' }
}

const writePin = (runDir: string, pin: { sessionId: string; transcriptPath: string; cwd: string; source: 'take' | 'fork' }, now: number) =>
  writePrivateFile(join(runDir, 'session.json'), JSON.stringify({ session_id: pin.sessionId, transcript_path: pin.transcriptPath, cwd: pin.cwd, source: pin.source, at: new Date(now).toISOString() }) + '\n')

const realPath = (path: string) => { try { return realpathSync(path) } catch { return path } }
const sameDir = (a: string | undefined, b: string) => !!a && realPath(a) === realPath(b)
const isDir = (path: string) => { try { return statSync(path).isDirectory() } catch { return false } }

/** The pin as it is, or the lack of one, with its time: what a step undoes to. */
function snapshot(path: string) {
  try { const info = statSync(path); return { data: readFileSync(path), atime: info.atime, mtime: info.mtime } } catch { return null }
}
type Snapshot = ReturnType<typeof snapshot>

function restore(path: string, snap: Snapshot) {
  if (!snap) { rmSync(path, { force: true }); return }
  writePrivateFile(path, snap.data)
  utimesSync(path, snap.atime, snap.mtime)  // a pin's age is its file's
}

function park(from: string, to: string) {
  const info = statSync(from)
  const temp = `${to}.tmp-${process.pid}`
  try {
    copyFileSync(from, temp)
    chmodSync(temp, 0o600)
    utimesSync(temp, info.atime, info.mtime)
    renameSync(temp, to)
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

/** Put the parked file back as it was, or take the file away when none was parked. */
function unpark(dir: string, runDir: string, name: string) {
  if (existsSync(join(dir, name))) park(join(dir, name), join(runDir, name))
  else rmSync(join(runDir, name), { force: true })
}

export interface TakeOptions {
  sentinelDir?: string
  now?: number
  /** Called before each step, by name. A throw is a failure at that step (tests). */
  step?: (name: string) => void
  /** Undo what was done when a step fails (default). Off, the failure stands as a crash would leave it (tests). */
  undo?: boolean
}

const stepsOf = (options: TakeOptions) => (name: string) => options.step?.(name)

/**
 * Put the bot on a copy of `target`. Only for a bot with no live session. `copy` is a copy
 * made earlier (/take last): the bot resumes it, with no new fork. A take that fails changes nothing.
 */
export function takeOnDisk(
  botName: string,
  target: Taken,
  copy?: { copyId: string; copyTranscriptPath: string },
  options: TakeOptions = {},
): { ok: true } | { ok: false } {
  const sentinelDir = options.sentinelDir ?? SENTINEL_DIR
  const runDir = runDirFor(botName, sentinelDir)
  const step = stepsOf(options)
  const undo: Array<() => void> = []
  try {
    ensurePrivateDir(join(sentinelDir, 'run')); ensurePrivateDir(runDir)
    const dir = parkDir(runDir)
    const was = Object.fromEntries(PARKED.map(name => [name, snapshot(join(runDir, name))])) as Record<typeof PARKED[number], Snapshot>

    step('park')
    undo.push(() => rmSync(dir, { recursive: true, force: true }))
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { mode: 0o700 })
    for (const name of PARKED) if (was[name]) park(join(runDir, name), join(dir, name))

    step('pin')
    undo.push(() => restore(join(runDir, 'session.json'), was['session.json']))
    writePin(runDir, {
      sessionId: copy?.copyId ?? target.sessionId,
      transcriptPath: copy?.copyTranscriptPath ?? target.transcriptPath,
      cwd: target.cwd,
      source: copy ? 'fork' : 'take',
    }, options.now ?? Date.now())

    step('clear')
    for (const name of ['session.json.previous', 'session.json.rejected'] as const) {
      undo.push(() => restore(join(runDir, name), was[name]))
      rmSync(join(runDir, name), { force: true })
    }

    step('mark')
    undo.push(() => rmSync(takenPath(runDir), { force: true }))
    writePrivateFile(takenPath(runDir), JSON.stringify({
      session_id: target.sessionId, name: target.name, cwd: target.cwd, transcript_path: target.transcriptPath,
      permission_mode: target.permissionMode, at: options.now ?? Date.now(), ...(target.dialog ? { dialog: true } : {}),
    }) + '\n')
    return { ok: true }
  } catch (err: any) {
    log(`[${botName}] Taking a session failed: ${err.message}`)
    if (options.undo !== false) {
      for (const run of undo.reverse()) {
        try { run() } catch (undoErr: any) { log(`[${botName}] Could not undo a step of the take: ${undoErr.message}`) }
      }
    }
    return { ok: false }
  }
}

/** The copy the bot has now: its pin, once the session has started it and written a turn. */
export function currentCopy(botName: string, sentinelDir = SENTINEL_DIR): { sessionId: string; transcriptPath: string } | null {
  const taken = readTaken(botName, sentinelDir)
  const pin = readRawPin(runDirFor(botName, sentinelDir))
  if (!taken || !pin || pin.sessionId === taken.sessionId || !existsSync(pin.transcriptPath)) return null
  return { sessionId: pin.sessionId, transcriptPath: pin.transcriptPath }
}

export type ReturnResult = { ok: true; copy: { sessionId: string; transcriptPath: string } | null; taken: Taken } | { ok: false }

/**
 * Take the bot off its take: its own conversation comes back as it was, and the copy is
 * remembered for /take last. Only for a bot with no live session. Undone when a step fails.
 */
export function returnOnDisk(botName: string, options: TakeOptions = {}): ReturnResult {
  const sentinelDir = options.sentinelDir ?? SENTINEL_DIR
  const runDir = runDirFor(botName, sentinelDir)
  const taken = readTaken(botName, sentinelDir)
  if (!taken) return { ok: false }
  const step = stepsOf(options)
  const copy = currentCopy(botName, sentinelDir)
  const was = Object.fromEntries(PARKED.map(name => [name, snapshot(join(runDir, name))])) as Record<typeof PARKED[number], Snapshot>
  const wasLast = snapshot(lastPath(runDir))
  try {
    const dir = parkDir(runDir)
    step('restore')
    for (const name of PARKED) unpark(dir, runDir, name)

    step('last')
    if (copy) {
      writePrivateFile(lastPath(runDir), JSON.stringify({
        session_id: taken.sessionId, name: taken.name, cwd: taken.cwd, transcript_path: taken.transcriptPath,
        permission_mode: taken.permissionMode, at: taken.at, copy_id: copy.sessionId, copy_transcript_path: copy.transcriptPath,
      }) + '\n')
    } else {
      rmSync(lastPath(runDir), { force: true })
    }

    step('unmark')
    rmSync(takenPath(runDir))
  } catch (err: any) {
    log(`[${botName}] Returning from a taken session failed: ${err.message}`)
    if (options.undo !== false) {
      for (const [name, snap] of Object.entries(was)) { try { restore(join(runDir, name), snap) } catch {} }
      try { restore(lastPath(runDir), wasLast) } catch {}
    }
    return { ok: false }
  }
  try { rmSync(parkDir(runDir), { recursive: true, force: true }) } catch {}
  return { ok: true, copy, taken }
}

export type Settled =
  | { taken: null; repaired?: 'orphan' }  // Not on a take
  | { taken: Taken; repaired?: undefined }  // On a take whose files agree
  | { taken: null; repaired: 'gone' | 'inconsistent'; was: Taken }  // On a take that was ended because it could not go on

/**
 * Whether the bot's files agree with each other, and a repair when they do not: a take or a
 * return that a crash left half done is finished or undone, a copy that never got a turn is
 * forked again from the original, and a take whose folder or transcripts are gone is ended.
 * The conversation is never started afresh in the taken folder.
 */
export function settleTake(botName: string, options: Pick<TakeOptions, 'sentinelDir' | 'now'> = {}): Settled {
  const sentinelDir = options.sentinelDir ?? SENTINEL_DIR
  const runDir = runDirFor(botName, sentinelDir)
  const taken = readTaken(botName, sentinelDir)
  const pin = readRawPin(runDir)
  if (!taken) {
    // A take whose last step never happened: the pin is the take's, and what was parked is the bot's.
    if (pin && (pin.source === 'take' || pin.source === 'fork') && existsSync(parkDir(runDir))) {
      for (const name of PARKED) { try { unpark(parkDir(runDir), runDir, name) } catch {} }
      try { rmSync(parkDir(runDir), { recursive: true, force: true }) } catch {}
      log(`[${botName}] A take was left half done — the bot's own conversation is back`)
      return { taken: null, repaired: 'orphan' }
    }
    return { taken: null }
  }

  const end = (repaired: 'gone' | 'inconsistent'): Settled => {
    log(`[${botName}] The taken session cannot go on (${repaired}) — returning to the bot's own conversation`)
    // Without the parked files nothing says what the bot's own pin was: a taken one must not stay.
    if (!existsSync(parkDir(runDir))) rmSync(join(runDir, 'session.json'), { force: true })
    const ended = returnOnDisk(botName, options)
    if (!ended.ok) rmSync(takenPath(runDir), { force: true })
    return { taken: null, repaired, was: taken }
  }
  // A return cut short: the bot's own pin is back, but taken.json is not yet gone. Finish it, whatever the folder.
  const parked = readRawPin(parkDir(runDir))
  if (parked && pin && pin.sessionId === parked.sessionId && pin.sessionId !== taken.sessionId) {
    log(`[${botName}] A return was left half done — finishing it`)
    if (!returnOnDisk(botName, options).ok) rmSync(takenPath(runDir), { force: true })
    return { taken: null, repaired: 'orphan' }
  }
  if (!isDir(taken.cwd)) return end('gone')
  const usable = (p: RawPin | null) => !!p && sameDir(p.cwd, taken.cwd) && (p.sessionId === taken.sessionId ? existsSync(taken.transcriptPath) : existsSync(p.transcriptPath))
  if (usable(pin)) return { taken }
  // A copy that never wrote a turn has no transcript: fork the original again.
  if (pin && pin.sessionId !== taken.sessionId && sameDir(pin.cwd, taken.cwd) && existsSync(taken.transcriptPath)) {
    try {
      writePin(runDir, { sessionId: taken.sessionId, transcriptPath: taken.transcriptPath, cwd: taken.cwd, source: 'take' }, options.now ?? Date.now())
      return { taken }
    } catch {}
  }
  return end(pin && sameDir(pin.cwd, taken.cwd) ? 'gone' : 'inconsistent')
}

// ── What the daemon tells the owner when a launch on a take could not be made ──
const lostTakes = new Map<string, Taken>()

/** A take ended because its copy could not be opened: for whoever tells the owner. */
export function noteTakeLost(botName: string, taken: Taken) {
  lostTakes.set(botName, taken)
}

/** The take lost since the last call, once. */
export function consumeTakeLost(botName: string): Taken | undefined {
  const lost = lostTakes.get(botName)
  lostTakes.delete(botName)
  return lost
}
