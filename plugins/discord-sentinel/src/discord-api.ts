// Calls to Discord's REST API: replies and notices to the owner.

import { log } from './log.ts'
import { type BotConfig, poolConfig, bots } from './state.ts'

// ── Health notifications ───────────────────────────────────────────────────────
const DISCORD_API = 'https://discord.com/api/v10'
const DISCORD_TIMEOUT_MS = 10_000  // A note wake waits for its notice: no request may hang

/** Text from another session can hold @everyone or a user id: no message pings anyone. */
const NO_MENTIONS = { parse: [] as string[] }

/** The id of a bot's DM channel with the owner; null when Discord gives none. */
export async function openDmChannel(token: string, ownerId: string): Promise<string | null> {
  const res = await fetch(`${DISCORD_API}/users/@me/channels`, {
    method: 'POST',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipient_id: ownerId }),
    signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
  })
  const dm = await res.json() as any
  return typeof dm?.id === 'string' && dm.id ? dm.id : null
}

/** The owner's message that an answer replies to. */
export interface CommandRef {
  chatId: string
  messageId: string
}

/** Post `content` as a reply to a message; false when Discord did not take it. */
export async function sendReply(token: string, to: CommandRef, content: string): Promise<boolean> {
  try {
    const res = await fetch(`${DISCORD_API}/channels/${to.chatId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, allowed_mentions: NO_MENTIONS, message_reference: { message_id: to.messageId, fail_if_not_exists: false } }),
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
    })
    if (!res.ok) log(`Reply failed: HTTP ${res.status}`)
    return res.ok
  } catch (err: any) {
    log(`Reply failed: ${err.message}`)
    return false
  }
}

/**
 * Sends a DM to the owner via Discord. By default uses the first registered
 * bot's token; pass a specific config to send via a particular bot (so the DM
 * shows up under that bot's chat — e.g., for per-bot rate-limit notifications).
 * `replyTo` answers that message instead, and falls back to the DM.
 */
export async function notifyOwner(message: string, viaBot?: BotConfig, replyTo?: CommandRef) {
  if (!poolConfig.owner_id) return

  const token = viaBot?.token ?? bots.values().next().value?.config.token
  if (!token) return
  if (replyTo && await sendReply(token, replyTo, message)) return

  try {
    const channel = await openDmChannel(token, poolConfig.owner_id)
    if (!channel) return

    // Send notification
    await fetch(`${DISCORD_API}/channels/${channel}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: message, allowed_mentions: NO_MENTIONS }),
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
    })
  } catch (err: any) {
    log(`Health notification failed: ${err.message}`)
  }
}
