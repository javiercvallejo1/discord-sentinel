// The owner's DM channel with each bot, remembered for wakes that carry no message.

import { readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { log } from './log.ts'
import type { MonitorIO } from './monitor.ts'
import { runDirFor, ensurePrivateDir, RUN_DIR, writePrivateFile, SENTINEL_DIR } from './paths.ts'
import type { BotState } from './state.ts'

// ── The owner's DM channel ─────────────────────────────────────────────────────
// A note wake has no incoming message to take it from. It is remembered in
// run/<bot>/dm-channel, written on every DM wake, or else looked up.

export const DM_CHANNEL_RE = /^\d{17,20}$/
const DM_LOOKUP_RETRY_MS = 60_000
const DM_LOOKUP_LOG_MS = 10 * 60_000

export const dmChannelFile = (botName: string) => join(runDirFor(botName), 'dm-channel')

export function rememberDmChannel(botName: string, state: BotState, id: string, owner: string) {
  state.dmChannel = { id, owner }
  try {
    ensurePrivateDir(RUN_DIR)
    ensurePrivateDir(runDirFor(botName))
    writePrivateFile(dmChannelFile(botName), `${id}\n`)
  } catch (err: any) {
    log(`[${botName}] Could not save the DM channel: ${err.message}`)
  }
}

export function knownDmChannel(botName: string, state: BotState, owner: string): string | undefined {
  if (state.dmChannel?.owner === owner) return state.dmChannel.id
  try {
    const id = readFileSync(dmChannelFile(botName), 'utf8').split('\n')[0]
    if (!DM_CHANNEL_RE.test(id)) return undefined
    state.dmChannel = { id, owner }
    return id
  } catch {
    return undefined
  }
}

/**
 * The saved channels are the previous owner's once the owner changes. Called
 * before .owner is rewritten.
 */
export function forgetDmChannels(botNames: string[], owner: string | null) {
  if (owner === null) return
  let previous = ''
  try { previous = readFileSync(join(SENTINEL_DIR, '.owner'), 'utf8').trim() } catch {}
  if (previous === owner) return
  for (const name of botNames) rmSync(dmChannelFile(name), { force: true })
}

/** Starts a lookup and returns: it never wakes anything, a later tick does. */
export function lookUpDmChannel(botName: string, state: BotState, io: Pick<MonitorIO, 'openDm' | 'ownerId'>, owner: string) {
  if (!io.openDm || state.dmLookup || Date.now() - (state.dmLookupFailedAt ?? 0) < DM_LOOKUP_RETRY_MS) return
  state.dmLookup = true
  const { token } = state.config
  const failed = (why: string) => {
    state.dmLookupFailedAt = Date.now()
    if (Date.now() - (state.dmLookupLoggedAt ?? 0) < DM_LOOKUP_LOG_MS) return
    state.dmLookupLoggedAt = Date.now()
    log(`[${botName}] Could not look up the owner's DM channel, so notes wait: ${why}`)
  }
  io.openDm(state.config, owner)
    .then(id => {
      // An answer for an owner or a token that has since changed is of no use.
      if (state.config.token !== token || io.ownerId?.() !== owner) return
      if (id && DM_CHANNEL_RE.test(id)) rememberDmChannel(botName, state, id, owner)
      else failed('Discord returned no channel')
    })
    .catch(err => failed(err.message))
    .finally(() => { state.dmLookup = false })
}
