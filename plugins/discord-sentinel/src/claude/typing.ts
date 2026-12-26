// Typing the note line into a running Claude Code session.

import { readFileSync } from 'fs'
import { spawnSync } from 'child_process'
import { join } from 'path'
import {
  stripAnsi,
  captureScreen,
  pause,
  classifyScreen,
  dialogOpen,
  dialogUnderTyping,
} from '../claude/prompts.ts'
import { runDirFor } from '../paths.ts'
import { screenExec } from '../screen.ts'
import { isWindows } from '../winscreen.ts'

// ── Typing into a session ──────────────────────────────────────────────────────
// Text that starts with "/" or "!" runs, so what is typed is chosen here:
//  - for a due note a fixed line, which the prompt hook answers with the note from
//    run/<bot>/note.txt. A note's own text is never typed.
//  - "/compact" and "/goal clear", for the owner's commands of those names.
//  - "/goal " followed by the owner's text, which only ever follows that: one line
//    of printable text (goalText), so it can neither be another command nor press
//    a key.
export const NOTE_LINE = '[discord-sentinel] A note is due.'  // Keep identical to bot-hook.sh
const TYPE_SETTLE_MS = 500  // For the screen to show what was typed
const CLEAR_SETTLE_MS = 150
const CLEAR_TRIES = 12  // ^U clears one line of wrapped text
const STUFF_MAX_BYTES = 500  // screen drops, without a word, a string of about 1 KB
export const GOAL_MAX = 400  // Cells on screen (a wide character takes two); more would scroll out of sight

export type TypeResult = 'sent' | 'not-now'

/**
 * Whether `line`, just typed, is what the input box holds: the last line of the
 * capture that has it is the prompt mark (which hardcopy mangles), a space and the
 * line. It must also be new: an earlier delivery still on the screen would pass
 * while a dialog had taken the typing.
 */
export function noteLineTyped(before: string, after: string, line: string): boolean {
  const holding = (text: string) => stripAnsi(text).split('\n').filter(l => l.includes(line))
  const now = holding(after)
  if (now.length <= holding(before).length) return false
  const last = now.at(-1)!
  const at = last.indexOf(line)
  return /^.{0,2}[ \u00a0\ufffd]$/u.test(last.slice(0, at)) && /^[ \u00a0]*$/.test(last.slice(at + line.length))
}

/** The owner's goal as it may follow "/goal ": one line, no control or format characters. */
export function goalText(text: string): string {
  // NFC: a decomposed accent would not compare with what Claude Code records.
  return text.normalize('NFC').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/ +/g, ' ').trim()
}

/** `text` in pieces screen takes, cut between characters. */
export function stuffChunks(text: string): string[] {
  const parts = ['']
  for (const char of text) {
    if (Buffer.byteLength(parts.at(-1)! + char) > STUFF_MAX_BYTES) parts.push('')
    parts[parts.length - 1] += char
  }
  return parts
}

/**
 * `text` as `screen -X stuff` has to be given it to type exactly that. The
 * versions Linux and Homebrew have parse it: "^M" and "\015" are Enter, "$HOME" is
 * expanded, and a text they cannot parse is dropped. The 4.00.03 of macOS does not.
 */
export function literalForScreen(text: string, version: string): string {
  return /version 4\.0?0\./.test(version) ? text : text.replace(/[\\^$]/g, '\\$&')
}

const screenVersion = () => isWindows
  ? screenExec(['--version'])
  : String(spawnSync('screen', ['--version'], { encoding: 'utf8', timeout: 5000 }).stdout ?? '')

// A rule of the prompt box. hardcopy writes the low byte of "─", a NUL, and a
// screen that is not in UTF-8 mode the character itself. The upper one has the
// session's name further along.
const RULE_RE = /^[\x00\u2500]{8,}/

/**
 * The prompt box that holds `head`, a command: what is between the last two
 * rules, the first line of it the mark, a space and the text. Under it there may
 * only be the footer: a menu or a dialog takes more lines. `rest` is what is on
 * screen outside the box.
 */
function commandBox(capture: string, head: string): { text: string; rest: string } | undefined {
  const lines = stripAnsi(capture).split('\n')
  const [top, bottom] = lines.flatMap((line, i) => RULE_RE.test(line) ? [i] : []).slice(-2)
  if (top === undefined || bottom === undefined) return
  if (lines.slice(bottom + 1).filter(l => l.trim()).length > 3) return
  const [first = '', ...wrapped] = lines.slice(top + 1, bottom)
  const start = new RegExp(`^(?=\\S).{0,2}?[ \u00a0\ufffd](?=${head}(?![^ \u00a0\ufffd]))`, 'u')
  if (!start.test(first)) return
  return {
    text: [first.replace(start, ''), ...wrapped].join(''),
    rest: [...lines.slice(0, top + 1), ...lines.slice(bottom)].join('\n'),
  }
}

const printable = (text: string) => text.replace(/[^\x21-\x7e]/g, '')

/**
 * Whether the box holds exactly `line`. Spaces and wrapping are not compared, and
 * of other characters only what hardcopy makes predictably: it writes the low byte
 * of each (so "…" reads "&"), or, from a screen not in UTF-8 mode, its raw bytes.
 */
function holdsLine(text: string, line: string): boolean {
  const lowBytes = Array.from(line, c => c.codePointAt(0)! > 0xffff ? '' : String.fromCharCode(c.codePointAt(0)! & 0xff)).join('')
  const shown = printable(text)
  return shown === printable(lowBytes) || shown === printable(line)
}

const commandHead = (line: string) => line.split(' ')[0]!

/** As noteLineTyped, for a command: the box holds it now, and did not before. */
export function commandTyped(before: string, after: string, line: string): boolean {
  const held = (capture: string) => {
    const box = commandBox(capture, commandHead(line))
    return !!box && holdsLine(box.text, line)
  }
  return !held(before) && held(after)
}

/**
 * Whether the session now running was started with the hook that answers a typed
 * line: settings.json is written at launch only, and a session keeps the hooks it
 * started with. There is no prompt hook before 2.3.0.
 */
export function hasPromptHook(botName: string): boolean {
  try {
    const { hooks } = JSON.parse(readFileSync(join(runDirFor(botName), 'settings.json'), 'utf8'))
    return hooks.UserPromptSubmit.some((entry: any) => entry.hooks.some((h: any) => String(h.command).includes('bot-hook.sh')))
  } catch {
    return false
  }
}

export interface TypeIO {
  list: () => string  // The raw output of `screen -ls`
  capture: (screenId: string) => Promise<string | null>
  stuff: (screenId: string, text: string) => void  // Throws when screen refuses
  settle: (ms?: number) => Promise<void>
}

const screenTypeIO: TypeIO = {
  list: () => {
    try {
      return screenExec(['-ls'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (err: any) {
      return err.code || err.signal ? '' : err.stdout?.toString() ?? ''  // As in listScreenIds
    }
  },
  capture: captureScreen,
  // -p 0: a detached screen has no current window.
  stuff: (screenId, text) => {
    const version = /[\\^$]/.test(text) ? screenVersion() : ''
    for (const part of stuffChunks(text)) {
      screenExec(['-S', screenId, '-p', '0', '-X', 'stuff', literalForScreen(part, version)], { timeout: 5000, stdio: 'ignore' })
    }
  },
  settle: (ms = TYPE_SETTLE_MS) => pause(ms),
}

/** The screen as it is, if something may be typed into it now. */
async function screenToTypeInto(screenId: string, io: TypeIO): Promise<string | undefined> {
  const entry = io.list().split('\n').find(l => l.trim().split(/\s+/)[0] === screenId)
  if (!entry || !/\((?:Multi, )?detached\)/i.test(entry)) return
  const capture = await io.capture(screenId)
  if (capture === null || classifyScreen(capture) || dialogOpen(capture)) return
  return capture
}

/**
 * Type `line` at a session's prompt and press Enter, only after seeing it there:
 * Enter confirms whatever a dialog has highlighted. Nothing is typed into a
 * screen someone is attached to. Never throws.
 */
export async function typeLine(screenId: string, line: string, io: TypeIO = screenTypeIO): Promise<TypeResult> {
  const clear = () => { try { io.stuff(screenId, '\u0015') } catch {} }  // ^U
  try {
    const before = await screenToTypeInto(screenId, io)
    if (before === undefined) return 'not-now'
    io.stuff(screenId, line)
    await io.settle()
    const after = await io.capture(screenId)
    if (after === null || dialogUnderTyping(after) || !noteLineTyped(before, after, line)) {
      clear()
      return 'not-now'
    }
    io.stuff(screenId, '\r')
    return 'sent'
  } catch {
    clear()
    return 'not-now'
  }
}

/** ^U until the box with `head` is seen gone. When it was never in sight, all the tries. */
async function clearBox(screenId: string, head: string, seen: boolean, io: TypeIO) {
  try {
    for (let i = 0; i < CLEAR_TRIES; i++) {
      io.stuff(screenId, '\u0015')
      await io.settle(CLEAR_SETTLE_MS)
      if (!seen) continue
      const now = await io.capture(screenId)
      if (now !== null && !commandBox(now, head)) return
    }
  } catch {}
}

/**
 * typeLine for "/compact", "/goal clear" and "/goal <goalText>", which may wrap.
 * Behind a line with an argument a space is typed: after a last "@word" it closes
 * the file menu, in which Enter would pick an entry. Not behind a bare command:
 * Claude Code then shows a hint in the box, and without it the menu above has the
 * command first. Never throws.
 */
export async function typeCommand(screenId: string, line: string, io: TypeIO = screenTypeIO): Promise<TypeResult> {
  const head = commandHead(line)
  let typed = false
  let seen = false
  try {
    const before = await screenToTypeInto(screenId, io)
    if (before === undefined) return 'not-now'
    typed = true
    io.stuff(screenId, line === head ? line : `${line} `)
    await io.settle()
    const after = await io.capture(screenId)
    const box = after === null ? undefined : commandBox(after, head)
    seen = !!box
    // The box's own words are left out: a goal may say what a dialog says.
    const dialog = after !== null && dialogUnderTyping(box?.rest ?? after)
    if (dialog && !box) {
      io.stuff(screenId, '\u0015')  // No more keys than that into a dialog
      return 'not-now'
    }
    if (!dialog && after !== null && commandTyped(before, after, line)) {
      io.stuff(screenId, '\r')
      return 'sent'
    }
  } catch {}
  if (typed) await clearBox(screenId, head, seen, io)
  return 'not-now'
}
