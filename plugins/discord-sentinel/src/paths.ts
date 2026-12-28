// Where the daemon keeps its files, the bot name rule, and how private directories and files are written.

import { writeFileSync, mkdirSync, statSync, chmodSync, rmSync, renameSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'

// ── Paths ──────────────────────────────────────────────────────────────────────
/** SENTINEL_DIR as an absolute path; unset or empty means the default install. */
export function resolveSentinelDir(value: string | undefined, home = homedir()): string {
  return value ? resolve(value) : join(home, '.claude', 'discord-sentinel')
}

export const SENTINEL_DIR = resolveSentinelDir(process.env.SENTINEL_DIR)
export const BOTS_FILE = join(SENTINEL_DIR, 'bots.json')
export const LOCKS_DIR = join(SENTINEL_DIR, 'locks')
export const LOGS_DIR = join(SENTINEL_DIR, 'logs')
const PERSONALITIES_DIR = join(SENTINEL_DIR, 'personalities')
export const CHANNELS_DIR = join(homedir(), '.claude', 'channels')
export const PLUGINS_DIR = join(homedir(), '.claude', 'plugins')

export const RUN_DIR = join(SENTINEL_DIR, 'run')

// Importing this module writes nothing: directories are made at start-up, and by
// the functions that write into them.
export function ensurePrivateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)  // `mode` only applies to a directory being created
}

export function createSentinelDirs() {
  for (const path of [LOCKS_DIR, LOGS_DIR, PERSONALITIES_DIR, RUN_DIR]) ensurePrivateDir(path)
}

/** A session id: it ends up in file names and on command lines, so it is checked first. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// A bot name becomes part of file paths, screen names and shell lines.
export const BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export function isValidBotName(name: string): boolean {
  return BOT_NAME_RE.test(name)
}

// ── Run directory ──────────────────────────────────────────────────────────────
// Per-bot runtime state in run/<bot>/, shared by the daemon and the session's
// hooks (scripts/bot-hook.sh).

export function runDirFor(botName: string, sentinelDir = SENTINEL_DIR): string {
  return join(sentinelDir, 'run', botName)
}

/**
 * (Re)write a file only the owner can read, in one step. A `mode` option alone
 * only applies to new files.
 */
export function writePrivateFile(path: string, content: string | Buffer, mode = 0o600) {
  const temp = `${path}.tmp-${process.pid}`
  rmSync(temp, { force: true })
  writeFileSync(temp, content, { mode })
  chmodSync(temp, mode)
  renameSync(temp, path)
}

export function mtimeOf(path: string): number | undefined {
  try { return statSync(path).mtimeMs } catch { return undefined }
}
