// The lock file that says a bot has a live session, and ending one.

import { readFileSync, existsSync, unlinkSync } from 'fs'
import { join } from 'path'
import { log } from './log.ts'
import { LOCKS_DIR } from './paths.ts'
import { quitScreen, screenNameFor } from './screen.ts'

// ── Lock management ────────────────────────────────────────────────────────────
export function getLockPath(botName: string): string {
  return join(LOCKS_DIR, `${botName}.lock`)
}

export function readPid(lockPath: string): number | null {
  try {
    const pid = parseInt(readFileSync(lockPath, 'utf8').trim(), 10)
    return isNaN(pid) ? null : pid
  } catch {
    return null
  }
}

export function isSessionActive(botName: string): boolean {
  const lockPath = getLockPath(botName)

  try {
    if (!existsSync(lockPath)) return false

    const pid = readPid(lockPath)
    if (pid === null) {
      unlinkSync(lockPath)
      return false
    }

    try {
      process.kill(pid, 0)
      return true
    } catch (err: any) {
      if (err.code === 'ESRCH') {
        log(`[${botName}] Stale lock (PID ${pid} dead) — cleaning up`)
        unlinkSync(lockPath)
        quitScreen(screenNameFor(botName))
        return false
      }
      if (err.code === 'EPERM') return true
      return false
    }
  } catch {
    return false
  }
}

/**
 * End a bot's session: SIGTERM the locked PID, drop the lock, quit its screen.
 * The lock monitor reclaims the gateway on its next tick.
 */
export function killSession(botName: string) {
  const pid = readPid(getLockPath(botName))
  if (pid !== null) {
    try {
      process.kill(pid, 'SIGTERM')
      log(`[${botName}] Sent SIGTERM to PID ${pid}`)
    } catch {}
  }
  try { unlinkSync(getLockPath(botName)) } catch {}
  quitScreen(screenNameFor(botName))
}

/**
 * A lock whose PID is alive but has no screen session is left over: the PID may
 * since have gone to another process (after a reboot, say), so it is not
 * signalled. The lock monitor reclaims the gateway on its next tick.
 */
export function dropStaleLock(botName: string) {
  const lockPath = getLockPath(botName)
  log(`[${botName}] Stale lock: PID ${readPid(lockPath)} is alive but there is no screen session — dropping the lock`)
  try { unlinkSync(lockPath) } catch {}
  quitScreen(screenNameFor(botName))
}

export const listsScreen = (ids: string[], botName: string) =>
  ids.some(id => id.slice(id.indexOf('.') + 1) === screenNameFor(botName))

/**
 * What to make of a live lock found while connecting. It is stale only when a
 * trusted listing shows no screen for it; in doubt the session is adopted, and
 * the monitor's own checks settle it.
 */
export function adoptionVerdict(screenIds: string[] | null, botName: string): 'adopt' | 'stale' {
  return screenIds && !listsScreen(screenIds, botName) ? 'stale' : 'adopt'
}

function removeLock(botName: string) {
  try {
    unlinkSync(getLockPath(botName))
    log(`[${botName}] Lock removed`)
  } catch {}
}
