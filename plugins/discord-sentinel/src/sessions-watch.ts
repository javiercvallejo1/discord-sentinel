// /sessions on: one bot tells the owner when one of their own sessions starts waiting for them.

import { readFileSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { type Listing, type SessionsDeps, listOpenSessions, numberFor, sessionNotice, sessionsAnswer } from './claude/open-sessions.ts'
import { log } from './log.ts'
import { renderMessage } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import { SENTINEL_DIR, writePrivateFile } from './paths.ts'
import type { BotState } from './state.ts'

export const WATCH_EVERY_MS = 60_000
export const WATCH_QUIET_MS = 2 * 60_000  // A session must have been idle or waiting this long
const TOLD_MAX = 300
const FILE_MAX = 64 * 1024

/** The watch survives a restart: which bot, and the waits it has told already (session id and last turn). */
export interface Watch { bot: string; told: string[] }

const watchFile = (dir: string) => join(dir, 'sessions-watch.json')

export function readWatch(dir = SENTINEL_DIR): Watch | null {
  try {
    if (statSync(watchFile(dir)).size > FILE_MAX) return null
    const raw = JSON.parse(readFileSync(watchFile(dir), 'utf8'))
    if (typeof raw?.bot !== 'string' || !Array.isArray(raw.told)) return null
    return { bot: raw.bot, told: raw.told.filter((k: unknown): k is string => typeof k === 'string').slice(-TOLD_MAX) }
  } catch {
    return null
  }
}

const writeWatch = (watch: Watch, dir = SENTINEL_DIR) =>
  writePrivateFile(watchFile(dir), JSON.stringify({ bot: watch.bot, told: watch.told.slice(-TOLD_MAX) }) + '\n')

const waitKey = (s: { sessionId: string; lastTurnAt: number }) => `${s.sessionId}:${s.lastTurnAt}`

/** /sessions on: this bot watches from now, in place of any other. What already waits is not reported: the answer is the list. */
export async function watchOn(botName: string, deps: SessionsDeps, labelOf: (bot: string) => string | undefined, dir = SENTINEL_DIR): Promise<string> {
  const listing: Listing = await listOpenSessions(deps, Infinity)
  const previous = readWatch(dir)
  if (listing.ok) {
    writeWatch({ bot: botName, told: listing.sessions.filter(s => s.state !== 'busy').map(waitKey) }, dir)
  } else {
    writeWatch({ bot: botName, told: previous?.told ?? [] }, dir)
  }
  const list = await sessionsAnswer(botName, deps, listing.ok ? { ok: true, sessions: listing.sessions.slice(0, 15) } : listing)
  const moved = previous && previous.bot !== botName ? labelOf(previous.bot) : undefined
  return [list, renderMessage('watch_on', {}) + (moved ? ` ${renderMessage('watch_moved', { other: moved })}` : '')].join('\n\n')
}

/** /sessions off. */
export function watchOff(dir = SENTINEL_DIR): string {
  const was = readWatch(dir)
  rmSync(watchFile(dir), { force: true })
  return renderMessage(was ? 'watch_off' : 'watch_off_none', {})
}

/**
 * Once a minute, for the bot that watches: tell the owner of each session that has been idle or
 * waiting for 2 minutes, once per wait. Not awaited by the tick; one check at a time.
 */
export function watchTick(botName: string, state: BotState, io: Pick<MonitorIO, 'notify' | 'take'>, deps: SessionsDeps, now = Date.now(), dir = SENTINEL_DIR) {
  if (state.watching || now - (state.watchAt ?? 0) < WATCH_EVERY_MS) return
  state.watchAt = now
  const watch = readWatch(dir)
  if (!watch || watch.bot !== botName) return
  state.watching = true
  checkWatch(botName, state, io, deps, watch, now, dir)
    .catch(err => log(`[${botName}] Watching sessions failed: ${err.message}`))
    .finally(() => { state.watching = false })
}

async function checkWatch(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, deps: SessionsDeps, watch: Watch, now: number, dir: string) {
  const listing = await listOpenSessions(deps, Infinity)
  if (!listing.ok) return
  const told = new Set(watch.told)
  const fresh = listing.sessions.filter(s => s.state !== 'busy' && now - s.lastTurnAt >= WATCH_QUIET_MS && !told.has(waitKey(s)))
  if (!fresh.length) return
  // Written before the sending: a restart in between must not tell the same wait twice.
  const kept = [...watch.told, ...fresh.map(waitKey)]
  const current = readWatch(dir)
  if (!current || current.bot !== botName) return  // Turned off or moved meanwhile
  writeWatch({ bot: botName, told: kept }, dir)
  for (const s of fresh) {
    await io.notify(sessionNotice(numberFor(botName, s.sessionId, now), s, now), state.config)
      .catch(err => log(`[${botName}] Notification failed: ${err.message}`))
  }
}
