// The daemon's log: writing it without tokens, and pruning old files.

import { writeFileSync, mkdirSync, unlinkSync, readdirSync, chmodSync } from 'fs'
import { join } from 'path'
import { LOGS_DIR } from './paths.ts'
import { bots } from './state.ts'

// Daily logs older than this are deleted at boot and then once a day.
const LOG_KEEP_DAYS = 30
export const HOUR_MS = 60 * 60_000
export const DAY_MS = 24 * 60 * 60 * 1000

// ── Logging ────────────────────────────────────────────────────────────────────
// Anything shaped like a Discord bot token.
const TOKEN_SHAPE_RE = /[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/g

/** Replace token-shaped strings, and every known secret, with "[REDACTED]". */
export function redactSecrets(text: string, knownSecrets: string[] = []): string {
  // Shape first: a short known secret replaced inside a token would break the
  // match and leave the rest of that token readable.
  let out = text.replace(TOKEN_SHAPE_RE, '[REDACTED]')
  for (const secret of knownSecrets) {
    if (secret) out = out.split(secret).join('[REDACTED]')
  }
  return out
}

export function log(msg: string) {
  const ts = new Date().toISOString()
  const tokens = Array.from(bots.values(), s => s.config.token)
  const line = redactSecrets(`[${ts}] ${msg}\n`, tokens)
  // Only for someone watching a terminal: the service managers redirect stderr
  // to a file, which would be a second, unpruned copy of the log.
  if (process.stderr.isTTY) process.stderr.write(line)
  try {
    mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 })
    const logFile = join(LOGS_DIR, `sentinel-${ts.slice(0, 10)}.log`)
    writeFileSync(logFile, line, { flag: 'a', mode: 0o600 })
  } catch {}
}

/**
 * Delete daily logs (sentinel-YYYY-MM-DD.log) dated more than `keepDays` before
 * `now`. Other files are left alone. Returns the names removed.
 */
export function pruneLogs(logsDir: string, now: number, keepDays = LOG_KEEP_DAYS): string[] {
  let names: string[]
  try { names = readdirSync(logsDir) } catch { return [] }

  // Compare whole UTC days, so a log dated exactly `keepDays` ago is kept
  // whatever the time of day.
  const today = Math.floor(now / DAY_MS)
  const removed: string[] = []
  for (const name of names.sort()) {
    const date = name.match(/^sentinel-(\d{4}-\d{2}-\d{2})\.log$/)?.[1]
    if (!date) continue
    if (!(today - Date.parse(`${date}T00:00:00Z`) / DAY_MS > keepDays)) continue
    try {
      unlinkSync(join(logsDir, name))
      removed.push(name)
    } catch {}
  }
  return removed
}

/** Owner-only access to the logs directory and every log already in it. */
export function restrictLogPermissions() {
  try { chmodSync(LOGS_DIR, 0o700) } catch {}
  let names: string[] = []
  try { names = readdirSync(LOGS_DIR) } catch {}
  for (const name of names) {
    if (!name.endsWith('.log')) continue
    try { chmodSync(join(LOGS_DIR, name), 0o600) } catch {}
  }
}

export function pruneOldLogs() {
  const removed = pruneLogs(LOGS_DIR, Date.now())
  if (removed.length) log(`Pruned ${removed.length} log file(s) older than ${LOG_KEEP_DAYS} days`)
}
