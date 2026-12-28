// /take and /back: a bot carries on with a copy of one of the owner's own sessions, and returns.

import { statSync } from 'fs'
import {
  type SessionsDeps,
  type OpenSession,
  listOpenSessions,
  readTranscriptTail,
  sessionNumbers,
  defaultSessionsDeps,
} from './claude/open-sessions.ts'
import { nextConversationText } from './claude/conversation.ts'
import { normalizePermissionMode, permissionFromTranscript, stricterMode } from './claude/settings.ts'
import { isSessionActive } from './locks.ts'
import { renderMessage } from './messages.ts'
import { type CommandRef } from './discord-api.ts'
import { type BotState } from './state.ts'
import { type Taken, type ReturnResult, readTaken, readLastCopy, takeOnDisk, returnOnDisk, takenDisplayName } from './taken.ts'

const SAID_CHARS = 1500
const MESSAGE_CHARS = 1950

/** What /take asks for: a number of the last list, or `last`; and the words after it. */
export type TakeRequest = { kind: 'number'; n: number; text: string } | { kind: 'last'; text: string } | { kind: 'usage' }

export function parseTake(rest: string): TakeRequest {
  const match = rest.trim().match(/^(?:(\d{1,3})|(last))(?:\s+([\s\S]*))?$/i)
  if (!match) return { kind: 'usage' }
  const text = (match[3] ?? '').trim()
  return match[1] ? { kind: 'number', n: Number(match[1]), text } : { kind: 'last', text }
}

export const TAKE_OWNER_ACTIVE_MS = 30 * 60_000  // A due note waits this long after the owner's last message to a bot on a copy
export const TAKE_WAIT_MS = 10 * 60_000  // An awake bot gets this long to finish its work before a /take or /back is dropped

/** A /take or /back that waits for an awake bot's work to end. */
export interface PendingTake {
  request: TakeRequest | 'back'
  ref: CommandRef
  at: number
}

/**
 * What an awake bot can be told at once about /take or /back: a refusal that needs no wait, or
 * undefined when the request has to wait for the bot's work to end. Nothing here changes a file.
 */
export function refuseTakeNow(botName: string, state: BotState, request: TakeRequest | 'back', now: number): string | undefined {
  const { label } = state.config
  if (request === 'back') return readTaken(botName) ? undefined : renderMessage('back_none', { label })
  if (request.kind === 'usage') return renderMessage('take_usage', { label })
  if (readTaken(botName)) return renderMessage('take_already', { label })
  if (request.kind === 'last') return readLastCopy(botName) ? undefined : renderMessage('take_last_none', { label })
  const ids = sessionNumbers(botName, now)
  if (!ids) return renderMessage('take_no_list', { label })
  return ids[request.n - 1] ? undefined : renderMessage('take_unknown_number', { label, n: String(request.n) })
}

/** The command's own answer once the bot is asleep: its text is not carried over. */
export function carryOutTake(botName: string, state: BotState, pending: Pick<PendingTake, 'request'>, deps: TakeDeps): Promise<TakeOutcome> {
  if (pending.request === 'back') return Promise.resolve(backAsleep(botName, state))
  const text = pending.request.kind !== 'usage' && pending.request.text ? renderMessage('take_text_dropped', {}) : ''
  return takeAsleep(botName, state, pending.request, deps).then(out => ({ ...out, text: out.ok && text ? `${out.text}\n${text}` : out.text }))
}

export interface TakeDeps {
  sessions: SessionsDeps
  /** The bots of the daemon, by name, for naming the one that has a session taken. */
  bots: () => Iterable<[string, BotState]>
}

export const defaultTakeDeps = (bots: () => Iterable<[string, BotState]>): TakeDeps => ({ sessions: defaultSessionsDeps(), bots })

export type TakeOutcome = { ok: true; text: string } | { ok: false; text: string }

const cutEnd = (text: string, max: number) => {
  const chars = Array.from(text)
  return chars.length > max ? `…${chars.slice(-max).join('')}` : text
}
const quote = (text: string) => text.split('\n').map(line => `> ${line}`).join('\n')

/** What the bot says once it is on the copy. The session's own words are data: quoted, and cut to fit one message. */
function takeAnswer(label: string, taken: Taken, ownMode: string, effective: string, shown: string): string {
  const name = takenDisplayName(taken.name)
  const folder = Array.from(taken.cwd.replace(/[\u0000-\u001f`]/g, ' ')).slice(-100).join('')
  const head = `**${label}** is on a copy of **${name}** (\`${folder}\`).`
  const mode = effective === ownMode ? '' : `\nPermissions: ${effective}, as in that session (this bot's own are looser).`
  const dialog = taken.dialog ? renderMessage('take_dialog', {}) : ''
  const tail = renderMessage('take_done_tail', {})
  let said = cutEnd(shown, SAID_CHARS)
  for (;;) {
    const text = [head + mode, said ? quote(said) : '', dialog, tail].filter(Boolean).join('\n\n')
    if (text.length <= MESSAGE_CHARS || !said) return text
    said = cutEnd(shown, Array.from(said).length - Math.max(50, text.length - MESSAGE_CHARS))
  }
}

/** The bot that has this session taken, by label: only a bot that is registered counts. */
function takenBy(sessionId: string, own: string, deps: TakeDeps): string | undefined {
  for (const [name, state] of deps.bots()) {
    if (name !== own && readTaken(name)?.sessionId === sessionId) return state.config.label
  }
  return undefined
}

const isDir = (path: string) => { try { return statSync(path).isDirectory() } catch { return false } }

/**
 * /take for a bot that is asleep: puts it on a copy. The text after the number is the caller's.
 * Nothing on disk changes across the one wait, for the sessions: the bot is looked at again after it.
 */
export async function takeAsleep(botName: string, state: BotState, request: TakeRequest, deps: TakeDeps): Promise<TakeOutcome> {
  const { label } = state.config
  const fail = (key: string, vars: Record<string, string> = {}): TakeOutcome => ({ ok: false, text: renderMessage(key, { label, ...vars }) })
  if (request.kind === 'usage') return fail('take_usage')
  if (readTaken(botName)) return fail('take_already')

  const ownMode = normalizePermissionMode(state.config.permission_mode)
  const settled = (taken: Taken, copy: { copyId: string; copyTranscriptPath: string } | undefined, shown: string): TakeOutcome => {
    // The bot may have been woken during the wait.
    if (state.status !== 'idle' || isSessionActive(botName)) return fail('take_raced')
    const effective = stricterMode(ownMode, taken.permissionMode)
    if (!takeOnDisk(botName, taken, copy).ok) return fail('take_failed')
    return { ok: true, text: takeAnswer(label, taken, ownMode, effective, shown) }
  }

  if (request.kind === 'last') {
    const last = readLastCopy(botName)
    if (!last || !isDir(last.cwd)) return fail('take_last_none')
    const other = takenBy(last.sessionId, botName, deps)
    if (other) return fail('take_taken', { bot: other })
    // The owner may have gone on with the copy at the desk: one conversation is never open in two places.
    const listing = await listOpenSessions(deps.sessions, Infinity)
    if (!listing.ok) return fail('take_unavailable')
    if (listing.sessions.some(s => s.sessionId === last.copyId)) return fail('take_last_open')
    const tail = readTranscriptTail(last.copyTranscriptPath)
    return settled(last, last, tail.lastWords ?? '')
  }

  const ids = sessionNumbers(botName, deps.sessions.now())
  if (!ids) return fail('take_no_list')
  const id = ids[request.n - 1]
  if (!id) return fail('take_unknown_number', { n: String(request.n) })

  const listing = await listOpenSessions(deps.sessions, Infinity)
  if (!listing.ok) return fail('take_unavailable')
  const found: OpenSession | undefined = listing.sessions.find(s => s.sessionId === id)
  if (!found) return fail('take_gone')
  if (found.state === 'busy') return fail('take_busy')
  const other = takenBy(id, botName, deps)
  if (other) return fail('take_taken', { bot: other })

  const tail = readTranscriptTail(found.transcriptPath)
  const taken: Taken = {
    sessionId: id, name: found.name, cwd: found.cwd, transcriptPath: found.transcriptPath,
    permissionMode: permissionFromTranscript(tail.permissionMode), at: deps.sessions.now(),
    ...(found.state === 'waiting' ? { dialog: true as const } : {}),
  }
  return settled(taken, undefined, tail.lastWords ?? found.lastWords)
}

/** What the owner is told about the copy a return leaves. Said only when the copy was used. */
function copyText(ret: Extract<ReturnResult, { ok: true }>): string {
  const { copy, taken } = ret
  if (!copy) return ''
  const dialog = taken.dialog ? renderMessage('back_dialog', {}) : ''
  return renderMessage('back_copy', { id: copy.sessionId, dialog, folder: taken.cwd.replace(/[\u0000-\u001f`]/g, ' ') })
}

/** /back for a bot that is asleep. */
export function backAsleep(botName: string, state: BotState): TakeOutcome {
  const { label } = state.config
  if (!readTaken(botName)) return { ok: false, text: renderMessage('back_none', { label }) }
  const ret = returnOnDisk(botName)
  if (!ret.ok) return { ok: false, text: renderMessage('back_failed', { label }) }
  const conversation = nextConversationText(botName, state.config, undefined, undefined, '')
  return { ok: true, text: [renderMessage('back_done', { label, conversation }), copyText(ret)].filter(Boolean).join('\n') }
}

/**
 * A command about the bot's own conversation (/new, /continue, /project <name>) comes while it is on
 * a take: the take is left first. `note` is for the owner, in front of the command's own answer.
 */
export function leaveTake(botName: string, state: BotState): { ok: boolean; note: string } {
  const taken = readTaken(botName)
  if (!taken) return { ok: true, note: '' }
  const ret = returnOnDisk(botName)
  if (!ret.ok) return { ok: false, note: renderMessage('back_failed', { label: state.config.label }) }
  const last = ret.copy ? renderMessage('take_left_last', {}) : ''
  return { ok: true, note: renderMessage('take_left', { name: takenDisplayName(taken.name), last }) }
}
