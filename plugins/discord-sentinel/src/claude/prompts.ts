// What is on a Claude Code session's screen: capturing it and recognising its prompts and dialogs.

import { readFileSync, unlinkSync } from 'fs'
import { execFileSync } from 'child_process'
import { join } from 'path'
import { LOCKS_DIR, ensurePrivateDir, writePrivateFile } from '../paths.ts'

// ── Stuck prompts ──────────────────────────────────────────────────────────────
// Two Claude Code prompts leave the screen session alive with the agent loop
// blocked: the workspace-trust question at startup, and the /rate-limit-options
// menu when the usage cap is hit. `screen -X stuff` does not reliably reach the
// TUI, and neither is ours to answer, so the daemon detects them in the screen's
// hardcopy, ends the session and tells the owner. The next DM resumes the
// conversation from disk.

export type ScreenState = 'rate-limit' | 'trust-prompt' | null

// Every pattern of a prompt must be on screen: a conversation may quote one.
const TRUST_PROMPT_PATTERNS: RegExp[] = [/Quick safety check/i, /Yes, I trust this folder/i]
const RATE_LIMIT_PATTERNS: RegExp[] = [/You've hit your limit/i, /\/rate-limit-options/]

/**
 * Strip common ANSI escape sequences from a terminal capture.
 * Conservative — handles CSI (`\x1b[…`) and OSC (`\x1b]…\x07`) sequences,
 * which is what claude-code emits.
 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
}

export function classifyScreen(text: string): ScreenState {
  const cleaned = stripAnsi(text)
  if (TRUST_PROMPT_PATTERNS.every(rx => rx.test(cleaned))) return 'trust-prompt'
  if (RATE_LIMIT_PATTERNS.every(rx => rx.test(cleaned))) return 'rate-limit'
  return null
}

const CAPTURE_WAIT_MS = 2000  // For screen to write the file; stalls over 600 ms occur under load
const CAPTURE_POLL_MS = 20
const CAPTURE_ATTEMPTS = 3

export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * The text of a file `screen -X hardcopy` is writing: the command can return
 * before screen has. Even a blank screen ends up non-empty, so the file is
 * complete once it is that and no longer grows. Null when the wait runs out.
 */
export async function readWhenComplete(path: string, waitMs = CAPTURE_WAIT_MS): Promise<string | null> {
  let previous = readFileSync(path, 'utf8')
  for (let waited = 0; waited < waitMs; waited += CAPTURE_POLL_MS) {
    await pause(CAPTURE_POLL_MS)
    const text = readFileSync(path, 'utf8')
    if (text && text.length === previous.length) return text
    previous = text
  }
  return null
}

/**
 * The visible screen of a session (`hardcopy` without `-h`, so no scrollback).
 * Null when it could not be captured whole, which says nothing about the screen.
 */
export async function captureScreen(sessionId: string): Promise<string | null> {
  const captureFile = join(LOCKS_DIR, `screen-${sessionId}.txt`)
  try {
    ensurePrivateDir(LOCKS_DIR)
    for (let attempt = 1; ; attempt++) {
      writePrivateFile(captureFile, '')  // screen writes into it and keeps its mode
      try {
        execFileSync('screen', ['-S', sessionId, '-p', '0', '-X', 'hardcopy', captureFile], { timeout: 5000, stdio: 'ignore' })
        break
      } catch (err: any) {
        // On a loaded machine screen now and then refuses a command. A timeout
        // is not retried: it has blocked long enough.
        if (err.code || err.signal || attempt >= CAPTURE_ATTEMPTS) return null
        await pause(CAPTURE_POLL_MS)
      }
    }
    return await readWhenComplete(captureFile)
  } catch {
    return null
  } finally {
    try { unlinkSync(captureFile) } catch {}
  }
}

/**
 * A dialog waits for an answer: its footer is at the foot of the screen. Typing
 * would choose in it, so this is asked before anything is typed.
 */
export function dialogOpen(capture: string): boolean {
  return footHolds(capture, 4, /esc to (cancel|close)/i)
}

// Some lines up: what typing into a dialog opens goes below the dialog's footer.
export const dialogUnderTyping = (capture: string) => footHolds(capture, 8, /esc to (cancel|close)|clear your message to answer/i)

function footHolds(capture: string, lines: number, words: RegExp): boolean {
  return stripAnsi(capture).split('\n').filter(l => l.trim()).slice(-lines).some(l => words.test(l))
}
