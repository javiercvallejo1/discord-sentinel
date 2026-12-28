// bots.json: reading it, applying changes and watching it.

import { readFileSync, watch, statSync, chmodSync, rmSync } from 'fs'
import { provisionChannels } from './channels.ts'
import { sessionMessagesProblem } from './claude/settings.ts'
import { notifyOwner } from './discord-api.ts'
import { dmChannelFile } from './dm-channel.ts'
import { disconnectBot, connectAndMonitor } from './gateway.ts'
import { log } from './log.ts'
import { stopLockMonitor } from './monitor.ts'
import { notifyBot } from './notify.ts'
import { BOTS_FILE, isValidBotName, BOT_NAME_RE, SENTINEL_DIR } from './paths.ts'
import { settleProject, parseProjects } from './projects.ts'
import {
  type PoolConfig,
  type BotConfig,
  DEFAULT_POOL,
  type BotState,
  newBotState,
  setPoolConfig,
  poolConfig,
  bots,
} from './state.ts'
import { publishStatus } from './status-file.ts'

// ── Registry management ────────────────────────────────────────────────────────
interface Registry {
  config: PoolConfig
  bots: Record<string, BotConfig>
}

/**
 * Parse bots.json. Returns null when the text is not a JSON object. A setting
 * missing from _config takes its default: an owner removed from the file must
 * stop being authorised.
 */
export function parseRegistry(text: string, defaults: PoolConfig): Registry | null {
  let raw: any
  try { raw = JSON.parse(text) } catch { return null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { _config, ...botEntries } = raw
  const owner = _config?.owner_id
  const config: PoolConfig = {
    // Text only: JSON.parse rounds an unquoted Discord id to another number.
    owner_id: typeof owner === 'string' ? owner : '',
    default_project: (typeof _config?.default_project === 'string' && _config.default_project) || defaults.default_project,
  }
  // Not the same as cleared, which is absent, null or "".
  if (_config?.check_updates === false) config.check_updates_off = true
  if (owner !== undefined && owner !== null && typeof owner !== 'string') config.owner_id_malformed = true
  return { config, bots: botEntries }
}

function loadBots(): Registry | null {
  let text: string
  try {
    text = readFileSync(BOTS_FILE, 'utf8')
  } catch {
    log('No bots.json found — empty registry')
    return { config: DEFAULT_POOL, bots: {} }
  }
  return parseRegistry(text, DEFAULT_POOL)
}

/** The registry entries that can be loaded, and a line about each that cannot. */
export function usableBots(entries: Record<string, unknown>): { bots: Record<string, BotConfig>; problems: string[] } {
  const bots: Record<string, BotConfig> = {}
  const problems: string[] = []
  for (const [name, entry] of Object.entries(entries)) {
    // The value is never quoted back: it may hold a token.
    if (!isValidBotName(name)) {
      problems.push(`Skipping bot ${JSON.stringify(name)}: names must match ${BOT_NAME_RE.source}`)
    } else if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof (entry as any).token !== 'string') {
      problems.push(`Skipping bot ${JSON.stringify(name)}: it needs to be an object with a "token" string`)
    } else {
      bots[name] = entry as BotConfig
    }
  }
  return { bots, problems }
}

/** What applying a registry does to the bots that are running. Tests replace it. */
export interface RegistryIO {
  stopMonitor: (state: BotState) => void
  disconnect: (botName: string, state: BotState) => Promise<void>
  connectAndMonitor: (botName: string, state: BotState) => Promise<void>
  removed?: (botName: string, state: BotState, project: string) => void  // An idle bot was moved back to default
}

const registryIO: RegistryIO = {
  stopMonitor: stopLockMonitor,
  disconnect: disconnectBot,
  connectAndMonitor: (botName, state) => connectAndMonitor(botName, state),
  removed: (botName, state, project) => notifyBot(botName, state, 'project_removed', { notify: notifyOwner }, { urgent: true, vars: { project } }),
}

/**
 * Bring the running bots in line with a registry: drop the ones that are gone,
 * connect the new ones, and give the rest their new settings. A bot that keeps
 * its token keeps its connection and takes the new config, which is what its
 * next launch reads.
 */
export async function applyRegistry(
  registry: Record<string, BotConfig>,
  running: Map<string, BotState>,
  io: RegistryIO = registryIO,
) {
  for (const [name, state] of running) {
    if (!(name in registry)) {
      log(`[${name}] Removed from registry — disconnecting`)
      io.stopMonitor(state)
      await io.disconnect(name, state)
      running.delete(name)
    }
  }

  for (const [name, config] of Object.entries(registry)) {
    const existing = running.get(name)
    if (!existing) {
      const state = newBotState(config)
      running.set(name, state)
      await io.connectAndMonitor(name, state)
    } else if (existing.config.token !== config.token) {
      // Settled before the first await: nothing can look at the bot in between.
      existing.config = config
      // Another bot account has another channel with the owner.
      existing.dmChannel = undefined
      rmSync(dmChannelFile(name), { force: true })
      settleIdle(name, existing, io)
      log(`[${name}] Token changed — reconnecting`)
      io.stopMonitor(existing)
      await io.disconnect(name, existing)
      await io.connectAndMonitor(name, existing)
    } else {
      existing.config = config
      settleIdle(name, existing, io)
    }
  }
}

/**
 * A project taken out of the configuration: the bot goes back to its own, unless a
 * session is running or starting, whose files these are. Said once to the owner.
 */
function settleIdle(botName: string, state: BotState, io: Pick<RegistryIO, 'removed'>) {
  if (state.status === 'active' || state.status === 'spawning') return
  const settled = settleProject(botName, state.config)
  if (settled.removed) io.removed?.(botName, state, settled.removed)
}

export async function syncBots() {
  const loaded = loadBots()
  if (!loaded) {
    // A typo in a hand edit must not take every bot offline.
    log('bots.json is not valid JSON — keeping the current bots until it is fixed')
    return
  }
  const { config } = loaded
  // Checked before anything uses a name: provisioning writes the token to a path
  // built from it.
  const { bots: registry, problems } = usableBots(loaded.bots)
  for (const problem of problems) log(problem)
  for (const [name, bot] of Object.entries(registry)) {
    for (const problem of parseProjects(bot.projects).problems) log(`[${name}] ${problem}`)
    const ignored = sessionMessagesProblem(name, bot.session_messages)
    if (ignored) log(ignored)
  }
  setPoolConfig(config)
  if (poolConfig.owner_id_malformed) log('owner_id must be a quoted string in bots.json — DMs are ignored until it is')
  else if (!poolConfig.owner_id) log('owner_id is not set in bots.json — DMs are ignored until it is')

  // bots.json holds the bot tokens. Only tighten a mode that needs it: a chmod
  // is itself a change the registry watcher reacts to.
  try {
    if (statSync(BOTS_FILE).mode & 0o077) chmodSync(BOTS_FILE, 0o600)
  } catch {}
  provisionChannels(registry, poolConfig.owner_id_malformed ? null : poolConfig.owner_id)
  await applyRegistry(registry, bots)
  publishStatus()
}

// ── Watch bots.json for changes ────────────────────────────────────────────────
// Watch the DIRECTORY instead of the file. On macOS, fs.watch watches the inode,
// not the path. When jq/mv atomically replaces bots.json, the old inode is deleted
// and the file watcher goes deaf. Watching the directory catches all changes
// including atomic replacements.
let reloadDebounce: ReturnType<typeof setTimeout> | null = null

export function watchRegistry() {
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
