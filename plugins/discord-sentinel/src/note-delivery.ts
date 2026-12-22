// Delivering due notes to an awake session by typing, and removing the delivered ones.

import { rmSync } from 'fs'
import { join } from 'path'
import { type TypeResult, NOTE_LINE } from './claude/typing.ts'
import { type NotesWake, buildNotesWakeFile } from './claude/wake-text.ts'
import { activityOf } from './commands.ts'
import { listsScreen } from './locks.ts'
import { log, DAY_MS } from './log.ts'
import type { MonitorIO } from './monitor.ts'
import { rearmNote, notesDirFor, noteGate, noteWhat, pendingNotes } from './notes.ts'
import { notifyBot } from './notify.ts'
import { runDirFor, writePrivateFile, mtimeOf } from './paths.ts'
import type { BotState } from './state.ts'
import {
  NOTE_TYPE_RETRY_MS,
  type TickInput,
  NOTE_RECEIPT_MS,
  lastTurnFailed,
  SETTINGS_IDLE_MS,
  NOTE_OVERDUE_MS,
  NOTE_GOAL_SETTLE_MS,
} from './tick.ts'
import { lostNoteWake } from './wake.ts'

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
      state.noteByKill ??= new Map()
      for (const { id } of typed.wake.notes) state.noteByKill.set(id, i.now)
      lostNoteWake(botName, state, io, typed.wake)
    }
  }
  // The turn that took the note may go on, or another may start with it: so not
  // only a newer turn-ended, but a bot that has stopped working.
  const { noteReceiptAt: at } = state
  if (at === undefined || !state.noteLaunch || i.turnEndedAt === undefined || i.turnEndedAt <= at || lastTurnFailed(i)) return
  // With a goal it may not stop working for hours: there a turn that ended well
  // after the receipt has had the note.
  if (
    !i.sessionActive || (i.goalActive && i.turnEndedAt - at >= NOTE_GOAL_SETTLE_MS) ||
    (activityOf({ ...i, goalActive: false }) !== 'working' && i.now - i.turnEndedAt >= SETTINGS_IDLE_MS)
  ) {
    deleteDeliveredNotes(botName, state)
  }
}

/**
 * Tell the owner of notes an awake bot has had due for long and not taken. Only
 * they can end a session that has work open. The time counts from the start of
 * the session: a fresh one gets its chance first.
 */
export function reportWaitingNotes(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, now: number) {
  if (state.typedNote || state.noteLaunch) return  // A delivery is under way
  const since = state.sessionStartedAt ?? now
  const waiting = pendingNotes(botName).filter(n =>
    now - Math.max(n.due, since) >= NOTE_OVERDUE_MS && now >= (state.noteNext?.get(n.id) ?? 0) &&
    !state.noteWaitingTold?.has(`${n.id}@${n.due}`))
  // At the limit of wakes, notes_held says it.
  if (!waiting.length || noteGate(state.noteWakes ?? [], now) === 'limit') return
  state.noteWaitingTold ??= new Set()
  for (const { id, due } of waiting) state.noteWaitingTold.add(`${id}@${due}`)
  notifyBot(botName, state, 'note_waiting', io, { urgent: true, vars: { what: noteWhat(waiting) } })
}
