// Each asleep bot's Discord connection: connecting, listening for the owner and disconnecting.

import { ActivityType, Client, GatewayIntentBits, GatewayDispatchEvents, Partials } from './external.ts'
import { spawnSession } from './claude/launch.ts'
import { notifyOwner } from './discord-api.ts'
import { isSessionActive, adoptionVerdict, dropStaleLock } from './locks.ts'
import { log } from './log.ts'
import { monitorIO, notifyBot, startLockMonitor } from './monitor.ts'
import { resolveProject, settleProject } from './projects.ts'
import { anyRequestExists, announceHonoured, honourRequests } from './requests.ts'
import { listScreenIds } from './screen.ts'
import { type BotConfig, type BotState, bots, poolConfig } from './state.ts'
import { handleWake, adoptSession } from './wake.ts'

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
/** The idle presence: the folder name of the default project, the name of a named one. Read when applied, so a switch shows. */
export function idleActivityFor(botName: string, config: BotConfig): string {
  const where = resolveProject(botName, config)
  const label = where.named ? where.name : where.folder.split('/').filter(Boolean).pop() || where.folder
  return `Idle — ${label} — DM to start`
}

/** After a switch while idle, the presence follows. */
export function refreshIdlePresence(botName: string, state: BotState) {
  if (state.status !== 'idle') return
  try {
    state.client?.user?.setPresence({
      status: 'idle',
      activities: [{ name: idleActivityFor(botName, state.config), type: ActivityType.Watching }],
    })
  } catch {}
}

function createClient(botName: string, config: BotConfig): Client {
  const idleActivity = idleActivityFor(botName, config)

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
      activities: [{ name: idleActivityFor(botName, bots.get(botName)?.config ?? config), type: ActivityType.Watching }],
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
    if (!state) return

    await handleWake(botName, state, data, {
      ...monitorIO,
      reply: async (data, text) => {
        const channel = await client.channels.fetch(data.channel_id)
        if (!channel || !('messages' in channel)) throw new Error('the channel has no messages')
        const msg = await (channel as any).messages.fetch(data.id)
        await msg.reply(text)
      },
      disconnect: disconnectBot,
      spawn: spawnSession,
    })
  })

  client.on('error', err => {
    log(`[${botName}] Client error: ${err.message}`)
  })

  return client
}

/** What connecting needs from outside. Tests replace it. */
export interface ConnectDeps {
  createClient: (botName: string, config: BotConfig) => Client
  isRegistered: (botName: string, state: BotState) => boolean
  notify?: (message: string, viaBot: BotConfig) => Promise<void>  // For what is found on connecting
  claudeDir?: string  // Where the saved conversations are (tests)
}

const connectDeps: ConnectDeps = {
  createClient,
  isRegistered: (botName, state) => bots.get(botName) === state,
}

export async function connectBot(botName: string, state: BotState, deps: ConnectDeps = connectDeps): Promise<void> {
  if (state.status === 'connecting' || state.status === 'disconnecting' || state.status === 'spawning' || state.status === 'active' || state.status === 'errored') return

  let active = isSessionActive(botName)
  // After a reboot the lock's PID may be an unrelated process.
  if (active && adoptionVerdict(listScreenIds(), botName) === 'stale') {
    dropStaleLock(botName)
    active = false
  }
  if (active) {
    log(`[${botName}] Active session detected — staying disconnected`)
    adoptSession(botName, state)
    return
  }

  // The configuration may have changed while the daemon was down.
  const settled = settleProject(botName, state.config)
  if (settled.removed) {
    notifyBot(botName, state, 'project_removed', { notify: deps.notify ?? notifyOwner }, { urgent: true, vars: { project: settled.removed } })
  }

  // A /new, /continue or /project request left by a session that is gone: honoured now, never dropped.
  if (anyRequestExists(botName)) {
    announceHonoured(botName, state, honourRequests(botName, state.config, {}, deps.claudeDir), { notify: deps.notify ?? notifyOwner })
  }

  state.status = 'connecting'
  const client = deps.createClient(botName, state.config)
  state.client = client

  try {
    await client.login(state.config.token)
    if (!deps.isRegistered(botName, state)) {
      // Removed from bots.json meanwhile: nothing else would close this client.
      client.destroy()
      state.client = null
      state.status = 'idle'
      return
    }
    state.status = 'idle'
    state.retryCount = 0
    state.reclaimAttempts = 0
    log(`[${botName}] Logged in — idle mode`)
  } catch (err: any) {
    state.status = 'errored'
    state.client = null
    if (!deps.isRegistered(botName, state)) return  // No retry for a removed bot
    state.retryCount++

    const delays = [5000, 10000, 30000, 60000, 300000]
    const delay = delays[Math.min(state.retryCount - 1, delays.length - 1)]
    log(`[${botName}] Login failed (attempt ${state.retryCount}): ${err.message} — retry in ${delay / 1000}s`)

    state.retryTimer = setTimeout(() => {
      state.status = 'idle' // Reset so connectBot's guard doesn't block
      connectBot(botName, state, deps)
    }, delay)
  }
}

/** Connect a bot and watch it, unless it was removed while connecting. */
export async function connectAndMonitor(botName: string, state: BotState, io: {
  connect: (botName: string, state: BotState) => Promise<void>
  isRegistered: ConnectDeps['isRegistered']
  monitor: (botName: string, state: BotState) => void
} = { connect: connectBot, isRegistered: connectDeps.isRegistered, monitor: startLockMonitor }) {
  await io.connect(botName, state)
  if (io.isRegistered(botName, state)) io.monitor(botName, state)
}

export async function disconnectBot(botName: string, state: BotState): Promise<void> {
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
