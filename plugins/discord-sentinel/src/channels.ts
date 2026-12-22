// The channel folder of each bot: its token file and allowlist.

import { readFileSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { forgetDmChannels } from './dm-channel.ts'
import { log } from './log.ts'
import { writePrivateFile, SENTINEL_DIR, CHANNELS_DIR } from './paths.ts'
import type { BotConfig } from './state.ts'

// ── Channel auto-provisioning ──────────────────────────────────────────────────
/**
 * The allowFrom list of a bot's access.json with the owner in it, and the
 * previous owner out if the owner changed or was cleared. Null when it can stay
 * as it is.
 */
export function updateAllowlist(allowFrom: unknown, owner: string, previousOwner: string): unknown[] | null {
  if (!owner && !previousOwner) return null
  const current: unknown[] = Array.isArray(allowFrom) ? allowFrom : []
  const next = current.filter(id => id === owner || !previousOwner || id !== previousOwner)
  if (owner && !next.includes(owner)) next.push(owner)
  return next.length === current.length && next.every((id, i) => id === current[i]) ? null : next
}

/** Keep the owner on the allowlist of a channel that already has one. */
function allowOwner(botName: string, accessFile: string, owner: string, previousOwner: string) {
  try {
    const access = JSON.parse(readFileSync(accessFile, 'utf8'))
    const allowFrom = updateAllowlist(access.allowFrom, owner, previousOwner)
    if (!allowFrom) return
    writePrivateFile(accessFile, JSON.stringify({ ...access, allowFrom }, null, 2))
    log(`[${botName}] Updated the owner in access.json`)
  } catch (err: any) {
    log(`[${botName}] Left access.json as it is: ${err.message}`)
  }
}

/**
 * Write every bot's channel config. The owner applied here is remembered in
 * .owner, so that a change made while the daemon was down is still a change. A
 * null owner is one that cannot be read: allowlists and the record stay as they are.
 */
export function provisionChannels(registry: Record<string, BotConfig>, owner: string | null) {
  const entries = Object.entries(registry)
  // With no bot to apply it to, the previous owner must not be forgotten.
  if (!entries.length) return
  const record = join(SENTINEL_DIR, '.owner')
  let previousOwner = ''
  try { previousOwner = readFileSync(record, 'utf8').trim() } catch {}
  for (const [name, config] of entries) provisionChannel(name, config, owner, previousOwner)
  forgetDmChannels(entries.map(([name]) => name), owner)
  if (owner !== null) writePrivateFile(record, `${owner}\n`)
}

function provisionChannel(botName: string, config: BotConfig, owner: string | null, previousOwner: string) {
  const channelDir = join(CHANNELS_DIR, `discord-${botName}`)
  mkdirSync(channelDir, { recursive: true, mode: 0o700 })

  const envFile = join(channelDir, '.env')
  writePrivateFile(envFile, `DISCORD_BOT_TOKEN=${config.token}\n`)

  const accessFile = join(channelDir, 'access.json')
  if (existsSync(accessFile)) {
    if (owner !== null) allowOwner(botName, accessFile, owner, previousOwner)
  } else if (owner) {
    writePrivateFile(accessFile, JSON.stringify({
      dmPolicy: 'allowlist',
      allowFrom: [owner],
      groups: {},
      pending: {},
    }, null, 2))
  }

  mkdirSync(join(channelDir, 'approved'), { recursive: true })
  mkdirSync(join(channelDir, 'inbox'), { recursive: true })

  log(`[${botName}] Channel config provisioned at ${channelDir}`)
}
