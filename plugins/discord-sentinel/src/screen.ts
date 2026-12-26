// The `screen` sessions on this machine: listing and ending them.

import { execFileSync, type ExecFileSyncOptions } from 'child_process'
import { existsSync } from 'fs'
import { dirname, join } from 'path'
import { SENTINEL_DIR } from './paths.ts'
import { isWindows, runScreen, screensDirFor } from './winscreen.ts'

/** winhost.ts: next to this module in src/, next to the built sentinel.ts when installed. */
export function winhostScript(): string {
  if (process.env.SENTINEL_WINHOST) return process.env.SENTINEL_WINHOST
  const candidates = [join(import.meta.dir, 'winhost.ts'), join(dirname(Bun.main), 'winhost.ts')]
  return candidates.find(p => existsSync(p)) ?? candidates[0]!
}

/**
 * `screen <args>`. On Windows there is no screen: winscreen.ts answers instead,
 * printing what screen would and throwing where it would fail.
 */
export function screenExec(args: string[], options: ExecFileSyncOptions & { encoding?: BufferEncoding } = {}): string {
  if (isWindows) return runScreen(screensDirFor(SENTINEL_DIR), winhostScript(), args)
  return String(execFileSync('screen', args, options) ?? '')
}

// ── Screen sessions ────────────────────────────────────────────────────────────
// `screen -S <name>` matches by prefix. With bots agent-1 and agent-10, a command
// for "claude-agent-1" lands on agent-10 when agent-1 is not running and is
// refused as ambiguous when both are. Sessions are therefore looked up by exact
// name in `screen -ls` and addressed by their full <pid>.<name> id.
export const screenNameFor = (botName: string) => `claude-${botName}`

export function matchScreenSessions(lsOutput: string, screenName: string): string[] {
  const ids: string[] = []
  for (const line of lsOutput.split('\n')) {
    const m = line.match(/^\s*(\d+)\.(\S+)/)
    if (m && m[2] === screenName) ids.push(`${m[1]}.${m[2]}`)
  }
  return ids
}

function screenSessions(screenName: string): string[] {
  let listing = ''
  try {
    listing = screenExec(['-ls'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (err: any) {
    // `screen -ls` exits non-zero on some versions even when it lists sessions.
    listing = err.stdout?.toString() ?? ''
  }
  return matchScreenSessions(listing, screenName)
}

export function quitScreen(screenName: string) {
  for (const id of screenSessions(screenName)) {
    try { screenExec(['-S', id, '-X', 'quit'], { timeout: 5000, stdio: 'ignore' }) } catch {}
  }
}

/**
 * Ids (<pid>.<name>) of every screen session, or null when the listing cannot be
 * trusted: screen timed out, was killed, could not run, or printed no listing.
 * Only a trusted listing may show that a session is gone.
 */
export function listScreenIds(command = 'screen', timeoutMs = 5000): string[] | null {
  let listing: string
  try {
    listing = command === 'screen'
      ? screenExec(['-ls'], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] })
      : execFileSync(command, ['-ls'], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (err: any) {
    // A plain non-zero exit is normal for `screen -ls`; `code` or `signal` is not.
    if (err.code || err.signal) return null
    listing = err.stdout?.toString() ?? ''
  }
  // The closing line of a complete listing.
  if (!/No Sockets found|\d+ Sockets? in /.test(listing)) return null
  return Array.from(listing.matchAll(/^\s*(\d+\.\S+)/gm), m => m[1])
}
