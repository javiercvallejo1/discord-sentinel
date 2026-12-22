// Notices to the owner about one bot, without repeating them too often.

import { log } from './log.ts'
import { renderMessage } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import { resolveProject } from './projects.ts'
import type { BotState } from './state.ts'

const NOTIFY_COOLDOWN_MS = 30 * 60 * 1000  // Per bot and message key
const FAILURE_BURST_MS = 60_000  // A failure notice comes once per failed turn: only bursts are held back

/**
 * Tell the owner. A lost wake, and an `urgent` message (one that ends a session
 * or answers a wake), is always sent; turn failures unless they come in a burst;
 * the rest at most once per cooldown. Not awaited: a slow request must not stall
 * the monitor.
 */
export function notifyBot(
  botName: string,
  state: BotState,
  key: string,
  io: Pick<MonitorIO, 'notify'>,
  { urgent = false, type = '', vars = {} }: { urgent?: boolean; type?: string; vars?: Record<string, string> } = {},
) {
  const now = Date.now()
  // The keys shared between failure types are throttled per type.
  const throttle = key === 'failure_other' || key === 'failure_exited' ? `${key}:${type}` : key
  const quiet = key.startsWith('failure_') ? FAILURE_BURST_MS : NOTIFY_COOLDOWN_MS
  state.notifiedAt ??= {}
  if (!urgent && key !== 'wake_lost' && now - (state.notifiedAt[throttle] ?? 0) < quiet) return
  state.notifiedAt[throttle] = now
  const message = renderMessage(key, {
    label: state.config.label,
    bot: botName,
    project: resolveProject(botName, state.config).folder,
    model: state.config.model || "Claude Code's default",
    type,
    ...vars,
  })
  io.notify(message, state.config).catch(err => log(`[${botName}] Notification failed: ${err.message}`))
}
