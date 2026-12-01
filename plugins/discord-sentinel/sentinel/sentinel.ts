#!/usr/bin/env bun
/**
 * Discord Sentinel — Bot pool manager with auto-spawn.
 *
 * Reads bot registry from bots.json, keeps idle bots online on Discord gateway.
 * When a user DMs an idle bot, spawns a Claude Code session in `screen` that
 * takes over the gateway. When the session ends, reclaims the gateway.
 *
 * Features:
 *   - Auto-provisions channel configs from bots.json
 *   - Spawns Claude sessions in detached `screen` on DM trigger
 *   - Lock-based session detection with PID liveness checks
 *   - Hot-reloads bots.json on file changes
 *   - Per-bot personality injection via DISCORD_BOT_NAME env var
 */

import {
  ActivityType,
  Client,
  GatewayIntentBits,
  GatewayDispatchEvents,
  Partials,
  ChannelType,
} from 'discord.js'
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  unlinkSync,
  watch,
  readdirSync,
  statSync,
  copyFileSync,
  chmodSync,
  openSync,
  closeSync,
  fstatSync,
  rmSync,
} from 'fs'
import { execFileSync } from 'child_process'
import { homedir } from 'os'
import { join } from 'path'

// ── Paths ──────────────────────────────────────────────────────────────────────
const SENTINEL_DIR = process.env.SENTINEL_DIR ?? join(homedir(), '.claude', 'discord-sentinel')
const BOTS_FILE = join(SENTINEL_DIR, 'bots.json')
const LOCKS_DIR = join(SENTINEL_DIR, 'locks')
const LOGS_DIR = join(SENTINEL_DIR, 'logs')
const PERSONALITIES_DIR = join(SENTINEL_DIR, 'personalities')
const CHANNELS_DIR = join(homedir(), '.claude', 'channels')
const PLUGIN_CACHE_DIR = join(homedir(), '.claude', 'plugins', 'cache', 'discord-sentinel', 'discord-sentinel')
const SYNCED_VERSION_FILE = join(SENTINEL_DIR, '.synced-version')

// Bounded retry on gateway reclaim. The lock monitor ticks every 3s; 10 attempts
// = 30s of churn before we crash-restart. Long enough to ride out transient
// races (lock cleanup vs. respawn), short enough to avoid silent zombie loops.
const MAX_RECLAIM_ATTEMPTS = 10

mkdirSync(LOCKS_DIR, { recursive: true })
mkdirSync(LOGS_DIR, { recursive: true })
mkdirSync(PERSONALITIES_DIR, { recursive: true })

// Daily logs older than this are deleted at boot and then once a day.
const LOG_KEEP_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

// A bot name becomes part of file paths, screen names and shell lines.
export const BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export function isValidBotName(name: string): boolean {
  return BOT_NAME_RE.test(name)
}

// ── Types ──────────────────────────────────────────────────────────────────────
interface BotConfig {
  token: string
  project?: string
  label: string
  approval_channel?: string
  timeout_hours?: number  // Kill the session N hours after it started. Omit or 0 to disable (default)
  auto_recover_rate_limit?: boolean  // Auto-recover when Claude rate-limit prompt blocks the session (default: true)
  model?: string  // Optional: passed to claude --model. Omit to inherit from ~/.claude/settings.json. Examples: "sonnet", "opus", "opusplan", "claude-fable-5"
  effort?: string  // Optional: passed to claude --effort (low|medium|high|xhigh|max). Omit to inherit effortLevel from ~/.claude/settings.json.
  permission_mode?: string | null  // Optional: "bypass" (default, no permission prompts) or one of PERMISSION_MODES. See normalizePermissionMode.
  idle_timeout_minutes?: number  // End the session N minutes after its last turn. Omit or 0 to disable (default)
}

interface PoolConfig {
  owner_id: string
  default_project: string
}

export interface BotState {
  config: BotConfig
  client: Client | null
  status: 'idle' | 'active' | 'errored' | 'disconnecting' | 'connecting' | 'spawning'
  retryCount: number
  retryTimer: ReturnType<typeof setTimeout> | null
  lockCheckTimer: ReturnType<typeof setInterval> | null
  reclaimAttempts?: number  // Consecutive failed gateway reclaims; trips a crash-restart at MAX_RECLAIM_ATTEMPTS
  tickRunning?: boolean  // The monitor tick is async; a new one waits for it
  failureHandledAt?: number  // mtime of the last failure.json acted on
  notifiedAt?: Record<string, number>  // Last notification per message key (cooldown)
  // About the current session; cleared by resetSessionState.
  sessionStartedAt?: number  // For a session this daemon launched: just before the launch
  expectReady?: boolean  // This daemon launched the session with a settings file, so its hooks should report in
  launchedPinned?: boolean  // That launch used --resume <pinned id>
  freshRetried?: boolean  // A fresh relaunch was already made for this wake
  readyAt?: number  // When the session first reported in
  notReadyNotified?: boolean
  pendingWake?: WakeMessage  // The waking DM, kept until the session is ready
  screenMisses?: number  // Consecutive trustworthy screen listings without this session
  tickCount?: number  // Throttles the screen checks
}

export function newBotState(config: BotConfig): BotState {
  return { config, client: null, status: 'idle', retryCount: 0, retryTimer: null, lockCheckTimer: null }
}

/** Forget everything about the session that is over, or about to be replaced. */
function resetSessionState(state: BotState) {
  state.sessionStartedAt = undefined
  state.expectReady = false
  state.launchedPinned = false
  state.freshRetried = false
  state.readyAt = undefined
  state.notReadyNotified = false
  state.pendingWake = undefined
  state.screenMisses = 0
  state.tickCount = 0
}

/**
 * Record a session this daemon has just launched. `startedAt` is from before the
 * launch: the session is ready once its hook touches run/<bot>/ready after that.
 */
export function markLaunched(
  state: BotState,
  startedAt: number,
  resume: ResumeMode['kind'],
  wake?: WakeMessage,
  freshRetried = false,
) {
  resetSessionState(state)
  state.status = 'active'
  state.sessionStartedAt = startedAt
  state.expectReady = true
  state.launchedPinned = resume === 'pinned'
  state.freshRetried = freshRetried
  state.pendingWake = wake
}

// ── State ──────────────────────────────────────────────────────────────────────
const bots = new Map<string, BotState>()
const spawnCooldown = new Map<string, number>()
let poolConfig: PoolConfig = {
  owner_id: '',
  default_project: join(homedir(), 'Documents'),
}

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

function log(msg: string) {
  const ts = new Date().toISOString()
  const tokens = Array.from(bots.values(), s => s.config.token)
  const line = redactSecrets(`[${ts}] ${msg}\n`, tokens)
  // Only for someone watching a terminal: the service managers redirect stderr
  // to a file, which would be a second, unpruned copy of the log.
  if (process.stderr.isTTY) process.stderr.write(line)
  try {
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
function restrictLogPermissions() {
  try { chmodSync(LOGS_DIR, 0o700) } catch {}
  let names: string[] = []
  try { names = readdirSync(LOGS_DIR) } catch {}
  for (const name of names) {
    if (!name.endsWith('.log')) continue
    try { chmodSync(join(LOGS_DIR, name), 0o600) } catch {}
  }
}

function pruneOldLogs() {
  const removed = pruneLogs(LOGS_DIR, Date.now())
  if (removed.length) log(`Pruned ${removed.length} log file(s) older than ${LOG_KEEP_DAYS} days`)
}

// ── Owner-facing copy ──────────────────────────────────────────────────────────
export const MESSAGES: Record<string, string> = {
  wake_ack: "Waking **{label}**… I'll answer your message as soon as I'm up.\n\nSend **/sleep** to end the session.",
  rate_limit_prompt: "⚠️ **{label}** hit Claude's usage limit and the session was stuck on the limit prompt. I ended it and the bot is idle again. DM it once the limit resets and it resumes the same conversation.",
  failure_rate_limit: "⚠️ **{label}**: a turn failed because of Claude's usage limit. The session is still up; DM again once the limit resets.",
  failure_authentication_failed: '⚠️ **{label}**: Claude Code reported an authentication failure. I ended the session; DM the bot again to start one with fresh credentials. If it keeps failing, run `claude` in a terminal and log in.',
  failure_billing_error: '⚠️ **{label}**: a turn failed with a billing error from Claude. Check your plan or API credits.',
  failure_model_not_found: '⚠️ **{label}**: the configured model `{model}` was not found. Fix "model" in bots.json; it applies from the next session.',
  trust_prompt: "⚠️ **{label}** is blocked by Claude Code's workspace-trust prompt for `{project}`. I ended the session. Open a terminal, run `claude` in that folder once, accept the prompt, then DM the bot again.",
  not_ready: '⚠️ **{label}** was started 2 minutes ago but has not reported ready. It may be waiting on a prompt: attach with `screen -r claude-{bot}` to look.',
  died_before_ready: '⚠️ **{label}** started but exited before it was ready, so your message was not handled. Run /doctor, then DM the bot again.',
}

/** The copy for `key`, with each {name} replaced by vars[name]. */
export function renderMessage(key: string, vars: Record<string, string>): string {
  return (MESSAGES[key] ?? key).replace(/\{(\w+)\}/g, (placeholder, name) => vars[name] ?? placeholder)
}

// ── Health notifications ───────────────────────────────────────────────────────
/**
 * Sends a DM to the owner via Discord. By default uses the first registered
 * bot's token; pass a specific config to send via a particular bot (so the DM
 * shows up under that bot's chat — e.g., for per-bot rate-limit notifications).
 */
async function notifyOwner(message: string, viaBot?: BotConfig) {
  if (!poolConfig.owner_id) return

  const token = viaBot?.token ?? bots.values().next().value?.config.token
  if (!token) return

  try {
    const API = 'https://discord.com/api/v10'
    const AUTH = `Bot ${token}`

    // Open DM channel with owner
    const dmRes = await fetch(`${API}/users/@me/channels`, {
      method: 'POST',
      headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_id: poolConfig.owner_id }),
    })
    const dm = await dmRes.json() as any
    if (!dm.id) return

    // Send notification
    await fetch(`${API}/channels/${dm.id}/messages`, {
      method: 'POST',
      headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: message }),
    })
  } catch (err: any) {
    log(`Health notification failed: ${err.message}`)
  }
}

// ── Screen sessions ────────────────────────────────────────────────────────────
// `screen -S <name>` matches by prefix. With bots agent-1 and agent-10, a command
// for "claude-agent-1" lands on agent-10 when agent-1 is not running and is
// refused as ambiguous when both are. Sessions are therefore looked up by exact
// name in `screen -ls` and addressed by their full <pid>.<name> id.
const screenNameFor = (botName: string) => `claude-${botName}`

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
    listing = execFileSync('screen', ['-ls'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (err: any) {
    // `screen -ls` exits non-zero on some versions even when it lists sessions.
    listing = err.stdout?.toString() ?? ''
  }
  return matchScreenSessions(listing, screenName)
}

export function quitScreen(screenName: string) {
  for (const id of screenSessions(screenName)) {
    try { execFileSync('screen', ['-S', id, '-X', 'quit'], { timeout: 5000, stdio: 'ignore' }) } catch {}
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
    listing = execFileSync(command, ['-ls'], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (err: any) {
    // A plain non-zero exit is normal for `screen -ls`; `code` or `signal` is not.
    if (err.code || err.signal) return null
    listing = err.stdout?.toString() ?? ''
  }
  // The closing line of a complete listing.
  if (!/No Sockets found|\d+ Sockets? in /.test(listing)) return null
  return Array.from(listing.matchAll(/^\s*(\d+\.\S+)/gm), m => m[1])
}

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
function stripAnsi(s: string): string {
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

/**
 * The visible screen of a session (`hardcopy` without `-h`, so no scrollback).
 * Empty on any error.
 */
export function captureScreen(sessionId: string): string {
  const captureFile = join(LOCKS_DIR, `screen-${sessionId}.txt`)
  try {
    execFileSync('screen', ['-S', sessionId, '-p', '0', '-X', 'hardcopy', captureFile], { timeout: 5000, stdio: 'ignore' })
    return readFileSync(captureFile, 'utf8')
  } catch {
    return ''
  } finally {
    try { unlinkSync(captureFile) } catch {}
  }
}

// ── Tick decisions ─────────────────────────────────────────────────────────────
const NOT_READY_AFTER_MS = 2 * 60_000  // Also how long after a launch a death counts as a failed launch
const IDLE_TRANSCRIPT_SLACK_MS = 10_000  // The transcript is still written just after a turn ends

/** Everything one monitor tick knows about a bot. Times are epoch milliseconds. */
export interface TickInput {
  status: BotState['status']
  sessionActive: boolean
  screenMisses: number  // Consecutive trustworthy listings without this bot's screen
  screen: ScreenState
  autoRecoverRateLimit: boolean
  now: number
  sessionStartedAt?: number
  readyAt?: number
  notReadyNotified: boolean
  expectReady: boolean  // True only for a session this daemon process launched with a settings file
  launchedPinned: boolean
  freshRetried: boolean
  timeoutHours: number
  idleTimeoutMinutes: number
  stoppedAt?: number
  transcriptMtime?: number
  sleepRequested: boolean
  failure?: { type: string; at: number }
  failureHandledAt: number
}

export type KillReason = 'stale-screen' | 'sleep' | 'trust-prompt' | 'rate-limit' | 'auth' | 'timeout' | 'idle'

export interface TickDecision {
  transition?: 'handoff' | 'reclaim' | 'respawn-fresh'
  kill?: KillReason
  notify?: string  // A key of MESSAGES
}

/** What to do about a bot now. The first matching rule wins. */
export function decideTick(i: TickInput): TickDecision {
  if (i.sessionActive && i.status === 'idle') return { transition: 'handoff' }

  if (!i.sessionActive && i.status === 'active') {
    // Dying soon, before it reported in, is what a failed launch looks like.
    const justLaunched = i.sessionStartedAt !== undefined && i.now - i.sessionStartedAt < NOT_READY_AFTER_MS
    if (i.expectReady && !i.readyAt && justLaunched) {
      if (i.launchedPinned && !i.freshRetried) return { transition: 'respawn-fresh' }
      return { transition: 'reclaim', notify: 'died_before_ready' }
    }
    return { transition: 'reclaim' }
  }

  if (!i.sessionActive || i.status !== 'active') return {}

  if (i.screenMisses >= 2) return { kill: 'stale-screen' }
  if (i.sleepRequested) return { kill: 'sleep' }
  if (i.screen === 'trust-prompt') return { kill: 'trust-prompt', notify: 'trust_prompt' }
  if (i.screen === 'rate-limit' && i.autoRecoverRateLimit) return { kill: 'rate-limit', notify: 'rate_limit_prompt' }

  if (i.failure && i.failure.at > i.failureHandledAt) {
    const notify = `failure_${i.failure.type}`
    return i.failure.type === 'authentication_failed' ? { notify, kill: 'auth' } : { notify }
  }

  const { sessionStartedAt: started, stoppedAt } = i
  if (i.timeoutHours > 0 && started && i.now - started >= i.timeoutHours * 3_600_000) return { kill: 'timeout' }

  if (
    i.idleTimeoutMinutes > 0 && stoppedAt &&
    (i.transcriptMtime ?? 0) <= stoppedAt + IDLE_TRANSCRIPT_SLACK_MS &&
    i.now - stoppedAt >= i.idleTimeoutMinutes * 60_000
  ) return { kill: 'idle' }

  if (i.expectReady && !i.readyAt && started && i.now - started >= NOT_READY_AFTER_MS && !i.notReadyNotified) {
    return { notify: 'not_ready' }
  }
  return {}
}

// ── Auto-sync from plugin cache ────────────────────────────────────────────────
// When the marketplace plugin updates (user pushes to the discord-sentinel repo →
// Claude Code refreshes the plugin cache), sync the runtime files from the new
// version into the deployed location and restart the daemon. Without this, the
// cache stays current but the long-running daemon still runs old code, and the
// hook scripts/configs drift out of sync — that's how bugs like
// 'session-start-hook.sh missing first-run setup' or
// 'plugin.json in wrong location' silently pile up.
//
// The check runs every 60s. The daemon stores the last-synced version hash in
// `.synced-version` (under SENTINEL_DIR). On change, copy files + exit cleanly;
// launchd/systemd's KeepAlive restarts us with the new code.

const PLUGIN_SYNC_INTERVAL_MS = 60_000

// Files the deployed daemon owns, mapped from plugin-cache source path → deployed name.
const PLUGIN_FILES_TO_SYNC: Array<[string, string, boolean]> = [
  // [src relative to plugin root, deployed file name, executable]
  ['sentinel/sentinel.ts',          'sentinel.ts',            false],
  ['sentinel/sentinel-lock.sh',     'sentinel-lock.sh',       true],
  ['scripts/discord-approve.sh',    'discord-approve.sh',     true],
  ['scripts/add-bot.sh',            'add-bot',                true],
  ['scripts/remove-bot.sh',         'remove-bot',             true],
  ['scripts/uninstall-daemon.sh',   'uninstall',              true],
  ['scripts/session-start-hook.sh', 'session-start-hook.sh',  true],
  ['package.json',                  'package.json',           false],
]

interface PluginVersion {
  hash: string
  path: string
  mtimeMs: number
  semver: [number, number, number] | null
}

/**
 * Parse a SemVer string into a numeric triple. Pre-release / build metadata
 * is ignored — only major.minor.patch participate in comparisons.
 */
function parseSemver(v: string | null): [number, number, number] | null {
  if (!v) return null
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)]
}

function semverCompare(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

/**
 * Pick the cache version we should treat as canonical.
 *
 * Selection priority:
 *   1. Higher SemVer (read from .claude-plugin/plugin.json inside each cache
 *      directory) wins.
 *   2. If two directories report the same SemVer, the most recently modified
 *      one wins.
 *   3. Directories without a parseable SemVer rank below any with one. When
 *      none have a SemVer, fall back to mtime so first-run hash-named dirs
 *      still resolve.
 *
 * Why not "latest by mtime"? Claude Code's plugin cache can hold multiple
 * directories for the same plugin name simultaneously — a SemVer-named dir
 * (e.g. `1.0.0/`) and a content-hash-named dir (e.g. `c6851c8783cf/`). The
 * mtime of those can flip on benign cache refreshes, and a stale older
 * snapshot reappearing with a fresh mtime would otherwise downgrade us.
 */
function findLatestPluginVersion(): PluginVersion | null {
  try {
    const entries = readdirSync(PLUGIN_CACHE_DIR)
    let best: PluginVersion | null = null
    for (const name of entries) {
      const p = join(PLUGIN_CACHE_DIR, name)
      try {
        const stat = statSync(p)
        if (!stat.isDirectory()) continue
        const semver = parseSemver(readPluginVersionFromManifest(p))
        const candidate: PluginVersion = { hash: name, path: p, mtimeMs: stat.mtimeMs, semver }
        if (!best) {
          best = candidate
          continue
        }
        // SemVer ranks above mtime. Either or both can be null.
        if (candidate.semver && best.semver) {
          const cmp = semverCompare(candidate.semver, best.semver)
          if (cmp > 0 || (cmp === 0 && candidate.mtimeMs > best.mtimeMs)) best = candidate
        } else if (candidate.semver && !best.semver) {
          best = candidate
        } else if (!candidate.semver && !best.semver) {
          if (candidate.mtimeMs > best.mtimeMs) best = candidate
        }
        // (candidate.semver null, best.semver non-null) → keep best.
      } catch {}
    }
    return best
  } catch {
    return null
  }
}

function readSyncedVersion(): string | null {
  try {
    return readFileSync(SYNCED_VERSION_FILE, 'utf8').trim() || null
  } catch {
    return null
  }
}

/**
 * Read the plugin's SemVer from .claude-plugin/plugin.json inside a cache
 * version directory. Returns null on any error so callers can fall back to
 * the hash-based label.
 */
function readPluginVersionFromManifest(pluginPath: string): string | null {
  try {
    const raw = readFileSync(join(pluginPath, '.claude-plugin', 'plugin.json'), 'utf8')
    const manifest = JSON.parse(raw) as { version?: string }
    return manifest.version ?? null
  } catch {
    return null
  }
}

/**
 * Read the SemVer from a package.json — used to discover the deployed runtime's
 * version, which we sync from the plugin's package.json (it's in
 * PLUGIN_FILES_TO_SYNC) but don't bring `.claude-plugin/plugin.json` for.
 */
function readPackageJsonVersion(dir: string): string | null {
  try {
    const raw = readFileSync(join(dir, 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as { version?: string }
    return pkg.version ?? null
  } catch {
    return null
  }
}

function writeSyncedVersion(hash: string) {
  try { writeFileSync(SYNCED_VERSION_FILE, hash + '\n') } catch {}
}

/**
 * Compare deployed sync version to the latest in the plugin cache. If newer,
 * copy the runtime files into SENTINEL_DIR, notify the owner, and exit so
 * launchd/systemd auto-restarts us with the new code.
 *
 * On the very first run after this feature is added, we record the current
 * cache version as the baseline and DON'T trigger an update — otherwise every
 * existing install would do a no-op self-restart on first boot.
 */
async function checkPluginUpdate(): Promise<void> {
  const latest = findLatestPluginVersion()
  if (!latest) return

  const synced = readSyncedVersion()

  const latestVersion = readPluginVersionFromManifest(latest.path) ?? latest.hash.slice(0, 12)

  if (!synced) {
    // First run after auto-sync was enabled — record baseline, no restart.
    writeSyncedVersion(latest.hash)
    log(`Auto-sync baseline recorded: v${latestVersion} (cache=${latest.hash.slice(0, 12)})`)
    return
  }

  if (synced === latest.hash) return

  // Downgrade guard: refuse to sync a strictly lower SemVer than what's already
  // deployed. The cache can hold multiple snapshots of the same plugin (e.g. a
  // SemVer-named `1.0.0/` next to a hash-named `c685…/`); if the candidate's
  // SemVer reads lower than the deployed `package.json`'s version we treat it
  // as a stale snapshot, not an update.
  const deployedSemver = parseSemver(
    readPluginVersionFromManifest(SENTINEL_DIR) ?? readPackageJsonVersion(SENTINEL_DIR)
  )
  if (latest.semver && deployedSemver && semverCompare(latest.semver, deployedSemver) < 0) {
    log(
      `Auto-sync skipped: cache v${latestVersion} is lower than deployed v` +
      `${deployedSemver.join('.')} — treating as stale snapshot.`
    )
    return
  }

  log(`Plugin update detected: v${latestVersion} (cache=${latest.hash.slice(0, 12)}). Syncing files...`)

  let copied = 0
  for (const [srcRel, dstName, exec] of PLUGIN_FILES_TO_SYNC) {
    const srcPath = join(latest.path, srcRel)
    const dstPath = join(SENTINEL_DIR, dstName)
    if (!existsSync(srcPath)) continue
    try {
      copyFileSync(srcPath, dstPath)
      if (exec) chmodSync(dstPath, 0o755)
      copied++
    } catch (err: any) {
      log(`  failed to sync ${srcRel} → ${dstName}: ${err.message}`)
    }
  }

  writeSyncedVersion(latest.hash)
  log(`Auto-sync: ${copied}/${PLUGIN_FILES_TO_SYNC.length} files synced. Restarting...`)

  try {
    await notifyOwner(`🔄 **Discord Sentinel auto-synced** to v${latestVersion}. Restarting daemon to pick up new code.`)
  } catch {}

  // Give the notification a moment to flush, then exit. KeepAlive restarts us.
  setTimeout(() => process.exit(0), 2000)
}

// ── Channel auto-provisioning ──────────────────────────────────────────────────
function provisionChannel(botName: string, config: BotConfig) {
  const channelDir = join(CHANNELS_DIR, `discord-${botName}`)
  mkdirSync(channelDir, { recursive: true, mode: 0o700 })

  const envFile = join(channelDir, '.env')
  writeFileSync(envFile, `DISCORD_BOT_TOKEN=${config.token}\n`, { mode: 0o600 })

  const accessFile = join(channelDir, 'access.json')
  if (!existsSync(accessFile) && poolConfig.owner_id) {
    writeFileSync(accessFile, JSON.stringify({
      dmPolicy: 'allowlist',
      allowFrom: [poolConfig.owner_id],
      groups: {},
      pending: {},
    }, null, 2))
  }

  mkdirSync(join(channelDir, 'approved'), { recursive: true })
  mkdirSync(join(channelDir, 'inbox'), { recursive: true })

  log(`[${botName}] Channel config provisioned at ${channelDir}`)
}

// ── Lock management ────────────────────────────────────────────────────────────
function getLockPath(botName: string): string {
  return join(LOCKS_DIR, `${botName}.lock`)
}

function readPid(lockPath: string): number | null {
  try {
    const pid = parseInt(readFileSync(lockPath, 'utf8').trim(), 10)
    return isNaN(pid) ? null : pid
  } catch {
    return null
  }
}

function isSessionActive(botName: string): boolean {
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
function killSession(botName: string) {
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
function dropStaleLock(botName: string) {
  const lockPath = getLockPath(botName)
  log(`[${botName}] Stale lock: PID ${readPid(lockPath)} is alive but there is no screen session — dropping the lock`)
  try { unlinkSync(lockPath) } catch {}
  quitScreen(screenNameFor(botName))
}

function removeLock(botName: string) {
  try {
    unlinkSync(getLockPath(botName))
    log(`[${botName}] Lock removed`)
  } catch {}
}

// ── Session resume detection ───────────────────────────────────────────────────
// Claude Code keeps per-project conversation logs at
//   ~/.claude/projects/<slug>/<session-id>.jsonl
// where <slug> is the project path with every non-alphanumeric character
// replaced by '-' (e.g. /a/b_c.d -> -a-b-c-d), not just slashes. Mirror that
// exactly or paths containing '_', '.' or spaces never match their real session
// dir and --continue is silently skipped on every relaunch. Trailing slashes are
// stripped because Claude resolves cwd without them before encoding.
//
// `claude --continue` needs one of those .jsonl files to exist. It is missing on
// a fresh project, and it goes missing again on a long-idle one: Claude sweeps
// session logs after `cleanupPeriodDays` (30 by default), so a bot that sat
// quiet for a month comes back to an empty dir. Either way claude exits within
// seconds ("No conversation found to continue"), the sentinel sees a dead PID
// and falls back to idle, and the bot looks like it is silently ignoring DMs.
// Only ask for --continue when there is actually something to continue.

/** Escape single quotes for safe interpolation inside a single-quoted shell string. */
const sq = (s: string) => s.replace(/'/g, "'\\''")

export function projectSessionsDir(projectDir: string, claudeDir = join(homedir(), '.claude')): string {
  const slug = projectDir.replace(/\/+$/, '').replace(/[^a-zA-Z0-9]/g, '-')
  return join(claudeDir, 'projects', slug)
}

export function hasResumableSession(projectDir: string, claudeDir?: string): boolean {
  try {
    return readdirSync(projectSessionsDir(projectDir, claudeDir)).some(f => f.endsWith('.jsonl'))
  } catch {
    return false
  }
}

/** Which conversation a new session picks up. */
export type ResumeMode = { kind: 'pinned'; sessionId: string } | { kind: 'continue' } | { kind: 'fresh' }

export interface LaunchOptions {
  claudeBin: string
  resume: ResumeMode
  model?: string
  effort?: string
  permissionMode?: string | null  // As written in bots.json; normalised here
  settingsPath?: string
  wakePromptPath?: string  // File whose content becomes the initial prompt
}

export const PERMISSION_MODES = ['auto', 'acceptEdits', 'manual', 'dontAsk', 'plan'] as const

/**
 * Only an unset value (absent or null), "bypass" or "bypassPermissions" skips
 * permission prompts. Anything unrecognised, such as a typo, falls back to "manual".
 */
export function normalizePermissionMode(mode: string | null | undefined): 'bypass' | typeof PERMISSION_MODES[number] {
  if (mode === undefined || mode === null || mode === 'bypass' || mode === 'bypassPermissions') return 'bypass'
  return PERMISSION_MODES.find(m => m === mode) ?? 'manual'
}

/**
 * The `exec` line of the spawn wrapper. `--model` and `--effort` are only passed
 * when the bot config sets them; otherwise claude inherits ~/.claude/settings.json.
 * The prompt goes last, after `--`, because `--channels` takes a list.
 */
export function claudeLaunchLine(o: LaunchOptions): string {
  const flags: string[] = []
  if (o.model) flags.push(`--model '${sq(o.model)}'`)
  if (o.effort) flags.push(`--effort '${sq(o.effort)}'`)
  flags.push('--channels plugin:discord@claude-plugins-official')
  const mode = normalizePermissionMode(o.permissionMode)
  flags.push(mode === 'bypass' ? '--dangerously-skip-permissions' : `--permission-mode '${mode}'`)
  if (o.settingsPath) flags.push(`--settings '${sq(o.settingsPath)}'`)
  if (o.resume.kind === 'pinned') flags.push(`--resume '${sq(o.resume.sessionId)}'`)
  if (o.resume.kind === 'continue') flags.push('--continue')
  if (o.wakePromptPath) flags.push(`-- "$(cat '${sq(o.wakePromptPath)}')"`)
  return `exec '${sq(o.claudeBin)}' ${flags.join(' ')}`
}

// ── Run directory ──────────────────────────────────────────────────────────────
// Per-bot runtime state in run/<bot>/, shared by the daemon and the session's
// hooks (scripts/bot-hook.sh).

export function runDirFor(botName: string, sentinelDir = SENTINEL_DIR): string {
  return join(sentinelDir, 'run', botName)
}

/** The turn failures a session reports through its StopFailure hook. */
export const FAILURE_TYPES = ['rate_limit', 'authentication_failed', 'billing_error', 'model_not_found'] as const

/** The settings file a bot session is started with (`claude --settings`). */
export function buildBotSettings(i: { sentinelDir: string; botName: string; approval: boolean }): {
  permissions: { allow: string[] }
  hooks: Record<string, unknown[]>
} {
  const script = (name: string) => `'${sq(join(i.sentinelDir, name))}'`
  const run = (command: string) => [{ type: 'command', command }]
  const botHook = (event: string, type?: string) =>
    run(`${script('bot-hook.sh')} ${event} '${sq(i.botName)}'${type ? ` ${type}` : ''}`)

  const hooks: Record<string, unknown[]> = {
    SessionStart: [{ matcher: '', hooks: botHook('session-start') }],
    Stop: [{ hooks: botHook('stop') }],
    StopFailure: FAILURE_TYPES.map(type => ({ matcher: type, hooks: botHook('stop-failure', type) })),
  }
  if (i.approval) {
    // A hook that Claude Code cancels does not block the tool, so the timeout is
    // explicit: the script answers well within it.
    hooks.PreToolUse = [{
      matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: script('discord-approve.sh'), timeout: 300 }],
    }]
  }

  // Byte for byte the command bot-hook.sh tells the model to run for /sleep, so
  // a bot that asks for permissions does not ask for this one.
  const sleepFile = join(runDirFor(i.botName, i.sentinelDir), 'sleep')
  return { permissions: { allow: [`Bash(touch '${sq(sleepFile)}')`] }, hooks }
}

/** The conversation a bot's last session reported through its SessionStart hook. */
export interface SessionPin {
  sessionId: string
  transcriptPath: string
  source: string
  at: number  // mtime of session.json in epoch ms; the JSON's own "at" only has second resolution
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Null when there is no usable pin: no file, bad JSON, no UUID session_id or no transcript_path. */
export function readSessionPin(runDir: string): SessionPin | null {
  try {
    // Read and stat one open file, so a replacement in between cannot pair the
    // content of one session with the time of another.
    const fd = openSync(join(runDir, 'session.json'), 'r')
    try {
      const raw = JSON.parse(readFileSync(fd, 'utf8'))
      const { session_id: sessionId, transcript_path: transcriptPath, source } = raw ?? {}
      // The id ends up on a command line.
      if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return null
      if (typeof transcriptPath !== 'string' || !transcriptPath) return null
      return {
        sessionId,
        transcriptPath,
        source: typeof source === 'string' ? source : '',
        at: fstatSync(fd).mtimeMs,
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * Which conversation the next session picks up. Once a bot has a pin file,
 * --continue is never used again: it takes whatever conversation is newest in the
 * project folder. It remains for a bot that has not been pinned yet.
 */
export function chooseResume(i: {
  pinFileExists: boolean
  pin: SessionPin | null
  transcriptExists: boolean
  projectHasSessions: boolean
}): ResumeMode {
  if (i.pinFileExists) {
    return i.pin && i.transcriptExists ? { kind: 'pinned', sessionId: i.pin.sessionId } : { kind: 'fresh' }
  }
  return { kind: i.projectHasSessions ? 'continue' : 'fresh' }
}

/** The DM that woke a bot. */
export interface WakeMessage {
  chatId: string
  messageId: string
  author: string
  content: string
  attachmentCount: number
}

/**
 * The initial prompt of a session started by a DM. No trailing newline: the
 * launch line passes it as "$(cat file)", which would strip one.
 */
export function buildWakePrompt(m: WakeMessage): string {
  const attachments = m.attachmentCount > 0
    ? `${m.attachmentCount} (use download_attachment with the ids above)`
    : '0'
  return [
    '[discord-sentinel] You were just woken by a Discord DM. It arrived before this session connected, so it will not come through the channel again. Handle it now and answer with the Discord reply tool.',
    '',
    `chat_id: ${m.chatId}`,
    `message_id: ${m.messageId}`,
    `from: ${m.author}`,
    `attachments: ${attachments}`,
    'message:',
    m.content,
    '',
    'After answering, call fetch_messages once for this chat_id to catch anything sent while you were starting.',
  ].join('\n')
}

// ── Session spawning ───────────────────────────────────────────────────────────
export interface SpawnWrapperOptions {
  botName: string
  config: BotConfig
  project: string
  channelDir: string
  claudeBin: string
  ownerId: string
  lockPath: string
  resume: ResumeMode
  settingsPath?: string
  wakePromptPath?: string
}

/**
 * The script screen runs for a session: env vars for personality and approval,
 * the project dir, the lock, then claude.
 */
export function buildSpawnWrapper(o: SpawnWrapperOptions): string {
  const lines = [
    '#!/bin/bash',
    'export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
    // A daemon started from a Claude Code shell would otherwise pass on a child-session marker that turns transcript saving off, breaking resume.
    'unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_CHILD_NOTES_DIR CLAUDE_CODE_SESSION_ID CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_PID',
    `export DISCORD_BOT_TOKEN='${sq(o.config.token)}'`,
    `export DISCORD_BOT_NAME='${sq(o.botName)}'`,
    `export DISCORD_STATE_DIR='${sq(o.channelDir)}'`,
    `export CLAUDE_PROJECT_DIR='${sq(o.project)}'`,
  ]

  // Set approval hook env vars if approval_channel is configured
  if (o.config.approval_channel) {
    lines.push(
      `export DISCORD_APPROVE_BOT_TOKEN='${sq(o.config.token)}'`,
      `export DISCORD_APPROVE_CHANNEL_ID='${sq(o.config.approval_channel)}'`,
      `export DISCORD_APPROVE_USER_ID='${sq(o.ownerId)}'`,
    )
  }

  // Guarantee the project dir exists and that we actually entered it before exec.
  // bots.json can be hand-edited (the docs show a direct jq path that skips
  // add-bot.sh's mkdir) and dirs can be removed after registration. An unguarded
  // `cd` to a missing dir fails silently, leaving claude to launch in the sentinel
  // dir where it blocks on a workspace-trust prompt inside a headless screen.
  //
  // The lock is the wrapper's own PID, which `exec` hands to claude. It is written
  // to a temp name and renamed so the lock monitor never reads a half-written file.
  const lock = sq(o.lockPath)
  lines.push(
    `mkdir -p '${sq(o.project)}'`,
    `cd '${sq(o.project)}' || { echo '[sentinel] project dir unavailable, aborting' >&2; exit 1; }`,
    `echo $$ > '${lock}.tmp' && mv '${lock}.tmp' '${lock}'`,
    claudeLaunchLine({
      claudeBin: o.claudeBin,
      resume: o.resume,
      model: o.config.model,
      effort: o.config.effort,
      permissionMode: o.config.permission_mode,
      settingsPath: o.settingsPath,
      wakePromptPath: o.wakePromptPath,
    }),
  )
  return lines.join('\n') + '\n'
}

/**
 * Start the wrapper in a detached screen and wait for the lock it writes.
 * Returns the PID of the running session, or null when none came up.
 */
export async function launchInScreen(
  screenName: string,
  wrapperScript: string,
  lockPath: string,
  attempts = 15,
): Promise<number | null> {
  quitScreen(screenName)  // An orphan with the same name would shadow the new session
  try { unlinkSync(lockPath) } catch {}

  execFileSync('screen', ['-dmS', screenName, wrapperScript], { timeout: 10000, stdio: 'ignore' })

  for (let i = 0; i < attempts; i++) {
    await new Promise(r => setTimeout(r, 500))
    const pid = readPid(lockPath)
    if (pid === null) continue
    try {
      process.kill(pid, 0)
      return pid
    } catch (err: any) {
      if (err.code === 'EPERM') return pid
    }
  }

  quitScreen(screenName)
  try { unlinkSync(lockPath) } catch {}
  return null
}

/** SENTINEL_CLAUDE_BIN if set, else the first common install location, else PATH. */
export function resolveClaudeBin(): string {
  if (process.env.SENTINEL_CLAUDE_BIN) return process.env.SENTINEL_CLAUDE_BIN
  const claudePaths = [
    join(homedir(), '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ]
  return claudePaths.find(p => existsSync(p)) ?? 'claude'
}

/** (Re)write a file only the owner can read. A `mode` option alone only applies to new files. */
function writePrivateFile(path: string, content: string) {
  rmSync(path, { force: true })
  writeFileSync(path, content, { mode: 0o600 })
  chmodSync(path, 0o600)
}

/**
 * Set up run/<bot>/ for a new session: drop what the last one left, write the
 * settings file and the wake prompt. session.json, the pin, stays.
 */
function prepareRunDir(botName: string, config: BotConfig, wake?: WakeMessage) {
  const runDir = runDirFor(botName)
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  chmodSync(runDir, 0o700)

  // wake.txt goes too, so an old message is never replayed.
  for (const name of ['sleep', 'failure.json', 'stopped-at', 'ready', 'wake.txt']) {
    rmSync(join(runDir, name), { recursive: true, force: true })
  }

  const settingsPath = join(runDir, 'settings.json')
  const settings = buildBotSettings({ sentinelDir: SENTINEL_DIR, botName, approval: !!config.approval_channel })
  writePrivateFile(settingsPath, JSON.stringify(settings, null, 2) + '\n')

  let wakePromptPath: string | undefined
  if (wake) {
    wakePromptPath = join(runDir, 'wake.txt')
    writePrivateFile(wakePromptPath, buildWakePrompt(wake))
  }
  return { runDir, settingsPath, wakePromptPath }
}

/**
 * Start a session for a bot, handing it the DM that woke it. Resumes the bot's
 * pinned conversation when it can, and starts fresh if that launch does not come
 * up. Returns the session's PID and how it was launched, or null when none is
 * running.
 */
export async function spawnSession(
  botName: string,
  config: BotConfig,
  wake?: WakeMessage,
): Promise<{ pid: number; resume: ResumeMode['kind'] } | null> {
  const project = config.project || poolConfig.default_project
  const permissionMode = normalizePermissionMode(config.permission_mode)
  if (permissionMode === 'manual' && config.permission_mode !== 'manual') {
    log(`[${botName}] Unrecognised permission_mode ${JSON.stringify(config.permission_mode)} — using "manual"`)
  }

  try {
    const { runDir, settingsPath, wakePromptPath } = prepareRunDir(botName, config, wake)

    const launch = async (resume: ResumeMode): Promise<number | null> => {
      const how = resume.kind === 'pinned' ? `pinned ${resume.sessionId.slice(0, 8)}`
        : resume.kind === 'continue' ? '--continue (no pin yet)' : 'fresh'
      log(`[${botName}] Launch: ${how}${config.model ? ` · model ${config.model}` : ''}${config.effort ? ` · effort ${config.effort}` : ''} · permission ${permissionMode}`)

      const wrapperScript = join(LOCKS_DIR, `spawn-${botName}.sh`)
      writeFileSync(wrapperScript, buildSpawnWrapper({
        botName,
        config,
        project,
        channelDir: join(CHANNELS_DIR, `discord-${botName}`),
        claudeBin: resolveClaudeBin(),
        ownerId: poolConfig.owner_id,
        lockPath: getLockPath(botName),
        resume,
        settingsPath,
        wakePromptPath,
      }), { mode: 0o700 })
      return launchInScreen(screenNameFor(botName), wrapperScript, getLockPath(botName))
    }

    // See "Session resume detection" above for why --continue is conditional.
    const pin = readSessionPin(runDir)
    const resume = chooseResume({
      pinFileExists: existsSync(join(runDir, 'session.json')),
      pin,
      transcriptExists: !!pin && existsSync(pin.transcriptPath),
      projectHasSessions: hasResumableSession(project),
    })

    let launched = resume
    let pid = await launch(launched)
    if (!pid && resume.kind === 'pinned') {
      // Never --continue here: it would pick up some other conversation.
      log(`[${botName}] Pinned conversation did not come up — starting a fresh one`)
      launched = { kind: 'fresh' }
      pid = await launch(launched)
    }

    log(pid
      ? `[${botName}] Session running in screen '${screenNameFor(botName)}' (PID ${pid})`
      : `[${botName}] No live session after spawn — it exited or never started`)
    return pid ? { pid, resume: launched.kind } : null
  } catch (err: any) {
    log(`[${botName}] Spawn failed: ${err.message}`)
    return null
  }
}

/**
 * True for a DM from the configured owner. With no owner configured nobody
 * qualifies: anyone who shares a server with the bot can DM it, and a DM starts
 * a session that runs without permission prompts.
 */
export function isOwnerDm(data: any, ownerId: string): boolean {
  if (!ownerId) return false
  if (data.author?.bot) return false
  if (data.channel_type !== undefined && data.channel_type !== 1) return false // 1 = DM
  return data.author?.id === ownerId
}

// ── Bot management ─────────────────────────────────────────────────────────────
function createClient(botName: string, config: BotConfig): Client {
  const project = config.project || poolConfig.default_project
  const projectName = project.split('/').pop() || project
  const idleActivity = `Idle — ${projectName} — DM to start`

  const client = new Client({
    intents: [
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.Guilds,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
    presence: {
      status: 'idle',
      activities: [{ name: idleActivity, type: ActivityType.Watching }],
    },
  })

  const applyIdlePresence = () => {
    if (bots.get(botName)?.status !== 'idle') return
    client.user?.setPresence({
      status: 'idle',
      activities: [{ name: idleActivity, type: ActivityType.Watching }],
    })
  }

  client.once('clientReady', c => {
    log(`[${botName}] Connected as ${c.user.tag} — idle mode`)
    applyIdlePresence()
  })

  // discord.js v14 doesn't replay ClientOptions.presence after gateway
  // RESUME / re-IDENTIFY, so over long uptimes bots drift to default presence.
  // Re-apply idle presence whenever a shard reconnects, but only if we're
  // actually idle — otherwise we'd overwrite an active session's presence.
  client.on('shardReady', applyIdlePresence)
  client.on('shardResume', applyIdlePresence)

  // discord.js v14 silently drops DM messageCreate events due to a partial
  // channel resolution bug. Use the raw websocket handler instead, then fetch
  // the full Message object from the API.
  client.ws.on(GatewayDispatchEvents.MessageCreate, async (data: any) => {
    if (!isOwnerDm(data, poolConfig.owner_id)) return

    const state = bots.get(botName)
    if (!state || state.status !== 'idle') return

    const now = Date.now()
    const last = spawnCooldown.get(botName) ?? 0
    if (now - last < 15000) return
    spawnCooldown.set(botName, now)

    state.status = 'spawning'

    try {
      // Fetch the full message: it is handed to the session, which was not
      // connected when it arrived. Without it the session still starts.
      let msg: any
      try {
        const channel = await client.channels.fetch(data.channel_id)
        if (channel && 'messages' in channel) msg = await (channel as any).messages.fetch(data.id)
      } catch (err: any) {
        log(`[${botName}] Could not fetch the waking DM: ${err.message}`)
      }

      let wake: WakeMessage | undefined
      if (msg) {
        wake = {
          chatId: data.channel_id,
          messageId: data.id,
          author: data.author.username,
          content: msg.content,
          attachmentCount: msg.attachments.size,
        }
        // state.config, not the config this client was created with: bots.json
        // may have been reloaded since.
        try {
          await msg.reply(renderMessage('wake_ack', { label: state.config.label }))
        } catch (err: any) {
          log(`[${botName}] Could not acknowledge the waking DM: ${err.message}`)
        }
      }
      log(`[${botName}] DM from ${data.author.username} — spawning session`)

      // MUST disconnect BEFORE spawning. With async sleep (non-blocking),
      // discord.js processes "kicked off" events and auto-reconnects, creating
      // a reconnection war with Claude's discord plugin. Disconnecting first
      // (client.destroy()) prevents auto-reconnect entirely.
      // The working hand-built version avoided this because Bun.sleepSync
      // blocked the event loop, preventing discord.js from reconnecting.
      await disconnectBot(botName, state)
      state.status = 'spawning' // Re-set after disconnectBot resets to 'idle'

      // Taken before the launch: the session counts as ready once its hook
      // reports in after this moment, which can be before spawnSession returns.
      const startedAt = Date.now()
      const launched = await spawnSession(botName, state.config, wake)
      if (launched) {
        markLaunched(state, startedAt, launched.resume, wake)
        return
      }
    } catch (err: any) {
      log(`[${botName}] Spawn error: ${err.message}`)
    }

    // No session came up. Leave 'spawning' first, or connectBot's guard returns
    // at once and the bot stays offline until the daemon restarts.
    // Only while this bot is still registered: it may have been removed from
    // bots.json during the spawn, and a client for it would belong to nobody.
    state.status = 'idle'
    notifyBot(botName, state, 'died_before_ready', monitorIO)
    if (!state.client && bots.get(botName) === state) {
      log(`[${botName}] Spawn failed — reclaiming gateway`)
      await connectBot(botName, state)
    }
  })

  client.on('error', err => {
    log(`[${botName}] Client error: ${err.message}`)
  })

  return client
}

async function connectBot(botName: string, state: BotState): Promise<void> {
  if (state.status === 'connecting' || state.status === 'disconnecting' || state.status === 'spawning' || state.status === 'active' || state.status === 'errored') return

  if (isSessionActive(botName)) {
    log(`[${botName}] Active session detected — staying disconnected`)
    state.status = 'active'
    // The lock monitor needs a start time; a session that predates this daemon
    // gets its lock's. It is never expected to report ready.
    const startedAt = state.sessionStartedAt ?? mtimeOf(getLockPath(botName)) ?? Date.now()
    resetSessionState(state)
    state.sessionStartedAt = startedAt
    return
  }

  state.status = 'connecting'
  const client = createClient(botName, state.config)
  state.client = client

  try {
    await client.login(state.config.token)
    state.status = 'idle'
    state.retryCount = 0
    state.reclaimAttempts = 0
    log(`[${botName}] Logged in — idle mode`)
  } catch (err: any) {
    state.status = 'errored'
    state.client = null
    state.retryCount++

    const delays = [5000, 10000, 30000, 60000, 300000]
    const delay = delays[Math.min(state.retryCount - 1, delays.length - 1)]
    log(`[${botName}] Login failed (attempt ${state.retryCount}): ${err.message} — retry in ${delay / 1000}s`)

    state.retryTimer = setTimeout(() => {
      state.status = 'idle' // Reset so connectBot's guard doesn't block
      connectBot(botName, state)
    }, delay)
  }
}

async function disconnectBot(botName: string, state: BotState): Promise<void> {
  // A pending login retry belongs to the old client: cancel it, and leave
  // 'errored' so the caller can connect again (connectBot refuses that status).
  if (state.retryTimer) {
    clearTimeout(state.retryTimer)
    state.retryTimer = null
    if (state.status === 'errored') state.status = 'idle'
  }
  if (!state.client) return

  state.status = 'disconnecting'

  try {
    state.client.destroy()
    log(`[${botName}] Disconnected`)
  } catch (err: any) {
    log(`[${botName}] Error during disconnect: ${err.message}`)
  }

  state.client = null
  state.status = 'idle'
}

// ── Lock monitoring ────────────────────────────────────────────────────────────
const MONITOR_INTERVAL_MS = 3000
const SCREEN_CHECK_TICKS = 5  // List and capture screens every N ticks (~15s)
const NOTIFY_COOLDOWN_MS = 30 * 60 * 1000  // Per bot and message key
const ALWAYS_SENT = ['died_before_ready', 'trust_prompt']  // They answer a wake the owner just sent

/** What a monitor tick does beyond files and processes. Tests replace it. */
export interface MonitorIO {
  listScreenIds: () => string[] | null
  captureScreen: (sessionId: string) => string
  notify: (message: string, viaBot: BotConfig) => Promise<void>
  connect: (botName: string, state: BotState) => Promise<void>
}

const monitorIO: MonitorIO = {
  listScreenIds: () => listScreenIds(),
  captureScreen,
  notify: notifyOwner,
  connect: connectBot,
}

/** Tell the owner, throttled unless the message is in ALWAYS_SENT. Not awaited: a slow request must not stall the monitor. */
function notifyBot(botName: string, state: BotState, key: string, io: MonitorIO) {
  const now = Date.now()
  state.notifiedAt ??= {}
  if (!ALWAYS_SENT.includes(key) && now - (state.notifiedAt[key] ?? 0) < NOTIFY_COOLDOWN_MS) return
  state.notifiedAt[key] = now
  const message = renderMessage(key, {
    label: state.config.label,
    bot: botName,
    project: state.config.project || poolConfig.default_project,
    model: state.config.model || "Claude Code's default",
  })
  io.notify(message, state.config).catch(err => log(`[${botName}] Notification failed: ${err.message}`))
}

function mtimeOf(path: string): number | undefined {
  try { return statSync(path).mtimeMs } catch { return undefined }
}

/** The failure the session's StopFailure hook recorded, if it is one we know. */
function readFailure(path: string, at: number): TickInput['failure'] {
  try {
    const type = JSON.parse(readFileSync(path, 'utf8'))?.error_type
    return FAILURE_TYPES.includes(type) ? { type, at } : undefined
  } catch {
    return undefined
  }
}

/**
 * Collect what is known about a bot. Also latches readiness and counts missing
 * screens, which build up over several ticks.
 */
function gatherTick(botName: string, state: BotState, io: MonitorIO): TickInput {
  const sessionActive = isSessionActive(botName)
  const runDir = runDirFor(botName)
  const pin = readSessionPin(runDir)

  // A signal left over from an earlier session is no signal.
  const during = (name: string) => {
    const at = mtimeOf(join(runDir, name))
    return at !== undefined && at >= (state.sessionStartedAt ?? 0) ? at : undefined
  }

  const readyAt = during('ready')
  if (
    state.status === 'active' && state.readyAt === undefined &&
    state.sessionStartedAt !== undefined && readyAt !== undefined
  ) {
    state.readyAt = readyAt
    state.pendingWake = undefined
    rmSync(join(runDir, 'wake.txt'), { force: true })
    log(`[${botName}] Session ready`)
  }

  let screen: ScreenState = null
  if (sessionActive && state.status === 'active') {
    state.tickCount = (state.tickCount ?? 0) + 1
    const ids = state.tickCount % SCREEN_CHECK_TICKS === 0 ? io.listScreenIds() : null
    if (ids) {
      const id = ids.find(id => id.slice(id.indexOf('.') + 1) === screenNameFor(botName))
      state.screenMisses = id ? 0 : (state.screenMisses ?? 0) + 1
      if (id) screen = classifyScreen(io.captureScreen(id))
      // Hooks do not run while the trust prompt is up, so a ready session is
      // past it and the words are part of its conversation.
      if (screen === 'trust-prompt' && state.readyAt !== undefined) screen = null
    }
  }

  const failedAt = during('failure.json')

  return {
    status: state.status,
    sessionActive,
    screenMisses: state.screenMisses ?? 0,
    screen,
    autoRecoverRateLimit: state.config.auto_recover_rate_limit !== false,
    now: Date.now(),
    sessionStartedAt: state.sessionStartedAt,
    readyAt: state.readyAt,
    notReadyNotified: !!state.notReadyNotified,
    expectReady: !!state.expectReady,
    launchedPinned: !!state.launchedPinned,
    freshRetried: !!state.freshRetried,
    // bots.json is edited by hand: a number may arrive as text.
    timeoutHours: Number(state.config.timeout_hours) || 0,
    idleTimeoutMinutes: Number(state.config.idle_timeout_minutes) || 0,
    stoppedAt: during('stopped-at'),
    transcriptMtime: pin ? mtimeOf(pin.transcriptPath) : undefined,
    sleepRequested: during('sleep') !== undefined,
    failure: failedAt === undefined ? undefined : readFailure(join(runDir, 'failure.json'), failedAt),
    failureHandledAt: state.failureHandledAt ?? 0,
  }
}

/** The session is over: take the gateway back. */
async function reclaimBot(botName: string, state: BotState, io: MonitorIO, notify?: string) {
  log(`[${botName}] Session ended — reclaiming gateway (idle mode)`)
  resetSessionState(state)
  state.status = 'idle'
  if (notify) notifyBot(botName, state, notify, io)
  await io.connect(botName, state)

  // Bounded retry: if reclaim keeps firing without ever transitioning to a
  // healthy 'idle' (login succeeded) or 'active' (session retook the lock),
  // we're stuck in a tight loop. Exit so launchd/systemd restarts us clean.
  // connectBot resets reclaimAttempts on successful login. The lock-monitor's
  // hand-off branch also resets it. So this only counts true failures.
  state.reclaimAttempts = (state.reclaimAttempts ?? 0) + 1
  if (state.reclaimAttempts >= MAX_RECLAIM_ATTEMPTS) {
    log(`[${botName}] Reclaim loop exhausted after ${state.reclaimAttempts} attempts — crash-restarting daemon`)
    try {
      await notifyOwner(`⚠️ Discord Sentinel: ${state.config.label} stuck in gateway-reclaim loop after ${state.reclaimAttempts} attempts. Crash-restarting daemon (KeepAlive will respawn).`)
    } catch {}
    setTimeout(() => process.exit(1), 1000)
  }
}

/**
 * The pinned conversation could not be resumed: drop the pin and launch again
 * with the same waking DM. The gateway stays released.
 */
async function respawnFresh(botName: string, state: BotState, io: MonitorIO) {
  log(`[${botName}] Pinned session ended before it was ready — launching a fresh one`)
  const wake = state.pendingWake
  state.status = 'spawning'
  let launched: Awaited<ReturnType<typeof spawnSession>> = null
  let startedAt = 0
  try {
    // The file has to stay: without it the next launch would use --continue.
    const runDir = runDirFor(botName)
    mkdirSync(runDir, { recursive: true, mode: 0o700 })
    writePrivateFile(join(runDir, 'session.json'), '{}\n')
    startedAt = Date.now()
    launched = await spawnSession(botName, state.config, wake)
  } catch (err: any) {
    log(`[${botName}] Fresh launch failed: ${err.message}`)
  }

  if (launched) {
    markLaunched(state, startedAt, launched.resume, wake, true)
    return
  }
  await reclaimBot(botName, state, io, 'died_before_ready')
}

/** One look at a bot, and whatever it calls for. Skipped while one is still running. */
export async function monitorTick(botName: string, state: BotState, io: MonitorIO = monitorIO): Promise<void> {
  if (state.tickRunning) return
  state.tickRunning = true
  try {
    const input = gatherTick(botName, state, io)
    const { transition, kill, notify } = decideTick(input)

    if (transition === 'handoff') {
      log(`[${botName}] Session started — handing off gateway`)
      await disconnectBot(botName, state)
      resetSessionState(state)
      state.status = 'active'
      state.sessionStartedAt = Date.now()
      state.reclaimAttempts = 0
    } else if (transition === 'reclaim') {
      await reclaimBot(botName, state, io, notify)
    } else if (transition === 'respawn-fresh') {
      await respawnFresh(botName, state, io)
    } else {
      if (input.failure && notify === `failure_${input.failure.type}`) state.failureHandledAt = input.failure.at
      if (notify === 'not_ready') state.notReadyNotified = true
      if (kill) {
        log(`[${botName}] Ending session: ${kill}`)
        // We ended it, so its death says nothing about the launch.
        state.expectReady = false
        state.pendingWake = undefined
        state.screenMisses = 0
        if (kill === 'stale-screen') dropStaleLock(botName)
        else killSession(botName)
        if (kill === 'sleep') rmSync(join(runDirFor(botName), 'sleep'), { recursive: true, force: true })
      }
      if (notify) notifyBot(botName, state, notify, io)
    }
  } finally {
    state.tickRunning = false
  }
}

function startLockMonitor(botName: string, state: BotState) {
  state.lockCheckTimer = setInterval(() => {
    monitorTick(botName, state).catch(err => log(`[${botName}] Monitor error: ${err.message}`))
  }, MONITOR_INTERVAL_MS)
}

function stopLockMonitor(state: BotState) {
  if (state.lockCheckTimer) {
    clearInterval(state.lockCheckTimer)
    state.lockCheckTimer = null
  }
}

// ── Registry management ────────────────────────────────────────────────────────
interface Registry {
  config: PoolConfig
  bots: Record<string, BotConfig>
}

/** Parse bots.json. Returns null when the text is not a JSON object. */
export function parseRegistry(text: string, defaults: PoolConfig): Registry | null {
  let raw: any
  try { raw = JSON.parse(text) } catch { return null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { _config, ...botEntries } = raw
  return {
    config: {
      owner_id: _config?.owner_id ?? defaults.owner_id,
      default_project: _config?.default_project || defaults.default_project,
    },
    bots: botEntries,
  }
}

function loadBots(): Registry | null {
  let text: string
  try {
    text = readFileSync(BOTS_FILE, 'utf8')
  } catch {
    log('No bots.json found — empty registry')
    return { config: poolConfig, bots: {} }
  }
  return parseRegistry(text, poolConfig)
}

async function syncBots() {
  const loaded = loadBots()
  if (!loaded) {
    // A typo in a hand edit must not take every bot offline.
    log('bots.json is not valid JSON — keeping the current bots until it is fixed')
    return
  }
  const { config, bots: registry } = loaded
  poolConfig = config
  if (!poolConfig.owner_id) log('owner_id is not set in bots.json — DMs are ignored until it is')

  // bots.json holds the bot tokens. Only tighten a mode that needs it: a chmod
  // is itself a change the registry watcher reacts to.
  try {
    if (statSync(BOTS_FILE).mode & 0o077) chmodSync(BOTS_FILE, 0o600)
  } catch {}
  const registryNames = new Set(Object.keys(registry))

  for (const [name, state] of bots) {
    if (!registryNames.has(name)) {
      log(`[${name}] Removed from registry — disconnecting`)
      stopLockMonitor(state)
      await disconnectBot(name, state)
      bots.delete(name)
    }
  }

  for (const [name, config] of Object.entries(registry)) {
    // Checked before anything uses the name: provisioning writes the token to a
    // path built from it.
    if (!isValidBotName(name)) {
      log(`Skipping bot ${JSON.stringify(name)}: names must match ${BOT_NAME_RE.source}`)
      continue
    }
    provisionChannel(name, config)

    const existing = bots.get(name)

    if (existing) {
      if (existing.config.token !== config.token) {
        log(`[${name}] Token changed — reconnecting`)
        stopLockMonitor(existing)
        await disconnectBot(name, existing)
        existing.config = config
        provisionChannel(name, config)
        await connectBot(name, existing)
        startLockMonitor(name, existing)
      } else {
        existing.config = config
      }
    } else {
      const state = newBotState(config)
      bots.set(name, state)
      await connectBot(name, state)
      startLockMonitor(name, state)
    }
  }
}

// ── Watch bots.json for changes ────────────────────────────────────────────────
// Watch the DIRECTORY instead of the file. On macOS, fs.watch watches the inode,
// not the path. When jq/mv atomically replaces bots.json, the old inode is deleted
// and the file watcher goes deaf. Watching the directory catches all changes
// including atomic replacements.
let reloadDebounce: ReturnType<typeof setTimeout> | null = null

function watchRegistry() {
  watch(SENTINEL_DIR, (_, filename) => {
    if (filename === 'bots.json') {
      if (reloadDebounce) clearTimeout(reloadDebounce)
      reloadDebounce = setTimeout(() => {
        log('bots.json changed — reloading')
        syncBots().catch(err => log(`Reload error: ${err.message}`))
      }, 500)
    }
  })
}

// ── Graceful shutdown ──────────────────────────────────────────────────────────
async function shutdown() {
  log('Shutting down...')
  for (const [name, state] of bots) {
    stopLockMonitor(state)
    await disconnectBot(name, state)
  }
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// ── Main ───────────────────────────────────────────────────────────────────────
// Guarded so sentinel.test.ts can import the helpers above without booting the
// daemon. `bun sentinel.ts` (the launchd/systemd entrypoint) still runs all of this.
if (import.meta.main) {
  restrictLogPermissions()
  log('Discord Sentinel starting...')
  try { chmodSync(SENTINEL_DIR, 0o700) } catch {}  // tokens live here: bots.json and the spawn wrappers
  pruneOldLogs()
  setInterval(pruneOldLogs, DAY_MS)
  await syncBots()
  watchRegistry()
  log(`Sentinel running — managing ${bots.size} bot(s), owner: ${poolConfig.owner_id || 'not set — DMs ignored'}`)

  // Notify owner on startup (useful for crash recovery detection via launchd KeepAlive)
  notifyOwner(`Sentinel started — managing ${bots.size} bot(s)`).catch(() => {})

  // Auto-sync from plugin cache: record baseline now, then poll every 60s.
  // On a newer version detected, copies runtime files + exits so KeepAlive restarts us.
  checkPluginUpdate().catch(err => log(`Initial plugin-sync check failed: ${err.message}`))
  setInterval(() => {
    checkPluginUpdate().catch(err => log(`Plugin-sync check failed: ${err.message}`))
  }, PLUGIN_SYNC_INTERVAL_MS)
}
