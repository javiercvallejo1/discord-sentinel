// Typing the note line into a running Claude Code session.

import { readFileSync } from 'fs'
import { execFileSync } from 'child_process'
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

// ── Typing into a session ──────────────────────────────────────────────────────
// A due note reaches an awake bot by a fixed line typed at its prompt, which the
// prompt hook answers with the note from run/<bot>/note.txt. Nothing else is ever
// typed: a note's text could start with "/" or "!" and would run.
export const NOTE_LINE = '[discord-sentinel] A note is due.'  // Keep identical to bot-hook.sh
const TYPE_SETTLE_MS = 500  // For the screen to show what was typed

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
  settle: () => Promise<void>
}

const screenTypeIO: TypeIO = {
  list: () => {
    try {
      return execFileSync('screen', ['-ls'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (err: any) {
      return err.code || err.signal ? '' : err.stdout?.toString() ?? ''  // As in listScreenIds
    }
  },
  capture: captureScreen,
  // -p 0: a detached screen has no current window.
  stuff: (screenId, text) => { execFileSync('screen', ['-S', screenId, '-p', '0', '-X', 'stuff', text], { timeout: 5000, stdio: 'ignore' }) },
  settle: () => pause(TYPE_SETTLE_MS),
}

/**
 * Type `line` at a session's prompt and press Enter, only after seeing it there:
 * Enter confirms whatever a dialog has highlighted. Nothing is typed into a
 * screen someone is attached to. Never throws.
 */
export async function typeLine(screenId: string, line: string, io: TypeIO = screenTypeIO): Promise<TypeResult> {
  const clear = () => { try { io.stuff(screenId, '\u0015') } catch {} }  // ^U
  try {
    const entry = io.list().split('\n').find(l => l.trim().split(/\s+/)[0] === screenId)
    if (!entry || !/\((?:Multi, )?detached\)/i.test(entry)) return 'not-now'
    const before = await io.capture(screenId)
    if (before === null || classifyScreen(before) || dialogOpen(before)) return 'not-now'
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
