// New versions of the plugin: noticing them, and installing one for the owner.

import { readFileSync, existsSync } from 'fs'
import { execFile } from 'child_process'
import { join } from 'path'
import { SESSION_ENV_VARS, resolveClaudeBin } from './claude/launch.ts'
import { log } from './log.ts'
import { renderMessage } from './messages.ts'
import { PLUGINS_DIR, SENTINEL_DIR, writePrivateFile } from './paths.ts'
import { PLUGIN_KEY, parseSemver, semverCompare, readVersion, type SyncOutcome } from './sync.ts'

const COMMAND_TIMEOUT_MS = 120_000
const [PLUGIN_NAME, MARKETPLACE] = PLUGIN_KEY.split('@')
const TOLD_FILE = 'update-told'  // The newest version the owner has been told about
const SCOPES = ['user', 'project', 'local', 'managed']
// Text that came from a manifest and goes to Discord and the log: nothing else is let through.
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/

export interface UpdateState {
  busy: boolean
  work?: Promise<void>  // The install that follows an answer, while it runs
}

export const newUpdateState = (): UpdateState => ({ busy: false })

export interface UpdateIO {
  pluginsDir: string
  sentinelDir: string
  autosync: boolean  // False: this install is updated by hand
  run: (args: string[]) => Promise<boolean>  // `claude` with these arguments; whether it exited 0
  daemonVersion: string | null  // What the running daemon is
  sync: () => Promise<SyncOutcome>  // The daemon's own update from the installed plugin, now
  notify: (message: string) => Promise<void>
  state: UpdateState
}

/** `claude`, with the arguments, without the markers of the session this daemon may have been started from. Only the exit code counts. */
function runClaude(args: string[]): Promise<boolean> {
  const env = { ...process.env }
  for (const name of SESSION_ENV_VARS) delete env[name]
  return new Promise(resolve => {
    execFile(resolveClaudeBin(), args, { env, timeout: COMMAND_TIMEOUT_MS }, err => resolve(!err))
  })
}

const hooks = { sync: async (): Promise<SyncOutcome> => 'nothing', notify: async (_message: string) => {}, daemonVersion: null as string | null }
const sharedState = newUpdateState()

/** What the daemon does that this file cannot import: its sync and its messages to the owner. */
export function setUpdateHooks(sync: () => Promise<SyncOutcome>, notify: (message: string) => Promise<void>, daemonVersion: string | null) {
  hooks.sync = sync
  hooks.notify = notify
  hooks.daemonVersion = daemonVersion
}

export function realUpdateIO(): UpdateIO {
  return {
    pluginsDir: PLUGINS_DIR,
    sentinelDir: SENTINEL_DIR,
    autosync: process.env.SENTINEL_DISABLE_AUTOSYNC !== '1',
    run: runClaude,
    daemonVersion: hooks.daemonVersion,
    sync: () => hooks.sync(),
    notify: message => hooks.notify(message),
    state: sharedState,
  }
}

function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

/** A version text that is safe to show: null for anything else. */
const cleanVersion = (value: unknown): string | null =>
  typeof value === 'string' && VERSION_RE.test(value) ? value : null

/** The plugin as Claude Code has it installed: its version and the scope to update it in. */
function installedEntry(pluginsDir: string): { version: string; scope?: string } | null {
  const entries = readJson(join(pluginsDir, 'installed_plugins.json'))?.plugins?.[PLUGIN_KEY]
  if (!Array.isArray(entries)) return null
  const updated = (e: any) => Date.parse(e?.lastUpdated) || 0
  const usable = entries.filter(e => e && cleanVersion(e.version))
    .sort((a, b) => updated(b) - updated(a))
  const entry = usable[0]
  if (!entry) return null
  return { version: entry.version, scope: SCOPES.includes(entry.scope) ? entry.scope : undefined }
}

/** The version the plugin's marketplace offers, from the plugin's manifest in the marketplace's folder. */
function offeredVersion(pluginsDir: string): string | null {
  const location = readJson(join(pluginsDir, 'known_marketplaces.json'))?.[MARKETPLACE]?.installLocation
  if (typeof location !== 'string' || !location) return null
  const listed = readJson(join(location, '.claude-plugin', 'marketplace.json'))?.plugins
  const source = Array.isArray(listed) ? listed.find((p: any) => p?.name === PLUGIN_NAME)?.source : null
  if (typeof source !== 'string' || !source.startsWith('./') || source.split('/').includes('..')) return null
  const manifest = join(location, source, '.claude-plugin', 'plugin.json')
  return existsSync(manifest) ? cleanVersion(readVersion(manifest)) : null
}

type Look =
  | { kind: 'refresh_failed' | 'unreadable' }
  | { kind: 'newest'; have: string }
  | { kind: 'newer'; have: string; latest: string; scope?: string }  // The plugin has to be updated
  | { kind: 'daemon_behind'; latest: string }  // The plugin is current, the running daemon is not

/** Refreshes the marketplace and compares what it offers with what is installed. */
async function look(io: UpdateIO): Promise<Look> {
  if (!await io.run(['plugin', 'marketplace', 'update', MARKETPLACE])) return { kind: 'refresh_failed' }
  const have = installedEntry(io.pluginsDir)
  const latest = offeredVersion(io.pluginsDir)
  const haveSemver = have && parseSemver(have.version)
  const latestSemver = latest && parseSemver(latest)
  if (!have || !latest || !haveSemver || !latestSemver) return { kind: 'unreadable' }
  if (semverCompare(latestSemver, haveSemver) <= 0) {
    const running = parseSemver(io.daemonVersion)
    if (running && semverCompare(haveSemver, running) > 0) return { kind: 'daemon_behind', latest: have.version }
    return { kind: 'newest', have: have.version }
  }
  return { kind: 'newer', have: have.version, latest, scope: have.scope }
}

/** The once-a-day check: tells the owner about a newer version, once per version. */
export async function dailyUpdateCheck(io: UpdateIO): Promise<void> {
  if (!io.autosync || io.state.busy) return
  io.state.busy = true
  try {
    const seen = await look(io)
    if (seen.kind === 'refresh_failed' || seen.kind === 'unreadable') return log(`Update check: ${seen.kind}`)
    if (seen.kind !== 'newer') return
    const toldPath = join(io.sentinelDir, TOLD_FILE)
    let told: string | null = null
    try { told = readFileSync(toldPath, 'utf8').trim() } catch {}
    const toldSemver = parseSemver(told)
    if (toldSemver && semverCompare(parseSemver(seen.latest)!, toldSemver) <= 0) return
    await io.notify(renderMessage('update_available', { latest: seen.latest, have: seen.have }))
    writePrivateFile(toldPath, `${seen.latest}\n`)
  } catch (err: any) {
    log(`Update check failed: ${err.message}`)
  } finally {
    io.state.busy = false
  }
}

/** After the answer: update the plugin, then let the daemon update itself from it. */
async function install(io: UpdateIO, seen: Look & { kind: 'newer' | 'daemon_behind' }) {
  const say = (key: string) => io.notify(renderMessage(key, { latest: seen.latest })).catch(err => log(`Update: notification failed: ${err.message}`))
  try {
    if (seen.kind === 'newer') {
      const scope = seen.scope ? ['--scope', seen.scope] : []
      if (!await io.run(['plugin', 'update', PLUGIN_KEY, ...scope])) return await say('update_install_failed')
    }
    // A failure the sync has already told the owner about is not told again.
    const outcome = await io.sync().catch(err => {
      log(`Update: the sync failed: ${err.message}`)
      return 'failed' as const
    })
    if (outcome === 'failed') await say('update_sync_failed')
  } finally {
    io.state.busy = false
  }
}

/** The answer to /update. An install that follows it runs on, and tells the owner if it fails. */
export async function updateAnswer(io: UpdateIO = realUpdateIO()): Promise<string> {
  if (!io.autosync) return renderMessage('update_by_hand', {})
  if (io.state.busy) return renderMessage('update_running', {})
  io.state.busy = true
  let started = false
  try {
    const seen = await look(io)
    if (seen.kind === 'newer' || seen.kind === 'daemon_behind') {
      started = true
      io.state.work = install(io, seen)
      return renderMessage('update_installing', { latest: seen.latest })
    }
    if (seen.kind === 'newest') return renderMessage('update_newest', { have: seen.have })
    return renderMessage(seen.kind === 'refresh_failed' ? 'update_refresh_failed' : 'update_unreadable', {})
  } finally {
    if (!started) io.state.busy = false
  }
}
