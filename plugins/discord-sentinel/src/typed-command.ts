// /compact and /goal: the commands the daemon types into a session, and the answers about them.

import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { readSessionPin } from './claude/conversation.ts'
import { goalFacts, transcriptFacts, type GoalFacts } from './claude/transcript.ts'
import { GOAL_MAX, goalText } from './claude/typing.ts'
import { tokensText } from './commands.ts'
import type { CommandRef } from './discord-api.ts'
import { listsScreen } from './locks.ts'
import { log } from './log.ts'
import { renderMessage } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import { runDirFor, writePrivateFile } from './paths.ts'
import type { BotState } from './state.ts'
import type { TickInput } from './tick.ts'

export const COMMAND_TIMEOUT_MS = 10 * 60_000  // Not typed, or typed and nothing to show for it
const COMMAND_RETRY_MS = 15_000  // After a line that could not be typed
const CLEAR_WORDS = /^(clear|stop|off|reset|none|cancel)$/i
const REASON_MAX = 400

export interface TypedRequest { kind: 'compact' | 'goal' | 'clear'; text: string }
/** One of them on its way into a session. Times are epoch milliseconds. */
export interface TypedCommand extends TypedRequest, CommandRef {
  at: number  // When the message with it reached the session, or the wake for it started: its turn ends later
  dueAt?: number  // Since when it could be typed
  typedAt?: number
  retryAt?: number
}

const commandName = ({ kind }: TypedRequest) => kind === 'compact' ? '/compact' : kind === 'goal' ? '/goal' : '/goal clear'
const lineOf = (c: TypedRequest) => c.kind === 'goal' ? `/goal ${c.text}` : commandName(c)

/** What "/compact …" or "/goal …" asks for: an answer at once, something to type, or to be shown the goal. */
export function typedRequest(label: string, name: 'compact' | 'goal', rest: string): { answer: string } | TypedRequest | 'show' {
  if (name === 'compact') return rest ? { answer: renderMessage('compact_words', { label }) } : { kind: 'compact', text: '' }
  const text = goalText(rest)
  if (!text) return 'show'
  if (CLEAR_WORDS.test(text)) return { kind: 'clear', text: '' }
  if (Bun.stringWidth(text) > GOAL_MAX) return { answer: renderMessage('goal_too_long', { label, max: String(GOAL_MAX) }) }
  return { kind: 'goal', text }
}

function goalOf(botName: string): GoalFacts | undefined {
  const pin = readSessionPin(runDirFor(botName))
  return pin ? goalFacts(pin.transcriptPath) : undefined
}

const cut = (text: string, max = REASON_MAX) => [...text].length > max ? `${[...text].slice(0, max).join('')}…` : text
const PAUSED = 'paused; any message to the bot carries it on'
const ASLEEP = 'asleep; the goal carries on at the next message'

/** The goal line of /status, while a goal is active. */
export function goalStatusLine(botName: string): string | undefined {
  const goal = goalOf(botName)
  if (goal?.state !== 'active') return
  return `Goal: ${cut(goal.condition ?? '(no text)', 100)}${goal.paused ? ` (${PAUSED})` : ''}`
}

/** The answer to a bare /goal. */
export function goalReport(botName: string, label: string, asleep: boolean): string {
  const goal = goalOf(botName)
  if (!goal || goal.state === 'cleared') return renderMessage('goal_none', { label })
  const turns = goal.iterations === undefined ? '' : ` after ${goal.iterations} turn${goal.iterations === 1 ? '' : 's'}`
  return [
    `**${label}** has a goal: ${goal.condition ?? '(no text)'}`,
    `State: ${goal.state === 'met' ? `met${turns}` : asleep ? ASLEEP : goal.paused ? PAUSED : 'active'}`,
    ...(goal.reason ? [`Last check: ${cut(goal.reason)}`] : []),
  ].join('\n')
}

/** The answer for a bot that is asleep, to what only an awake one can be typed. */
export function asleepAnswer(botName: string, label: string, request: TypedRequest): string {
  if (request.kind === 'compact') return renderMessage('compact_asleep', { label })
  return renderMessage(goalOf(botName)?.state === 'active' ? 'goal_asleep_clear' : 'goal_none', { label })
}

function tell(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, to: CommandRef, key: string, vars: Record<string, string> = {}) {
  io.notify(renderMessage(key, { label: state.config.label, ...vars }), state.config, { chatId: to.chatId, messageId: to.messageId })
    .catch(err => log(`[${botName}] Notification failed: ${err.message}`))
}

const goalFile = (botName: string) => join(runDirFor(botName), 'goal.json')
/** Whatever was not typed, or is given up, must not meet a later goal typed at the terminal. */
const forgetGoalFile = (botName: string) => { try { rmSync(goalFile(botName), { force: true }) } catch {} }

/** Take a command of an awake bot's owner: one at a time, the newer one first. */
export function requestTyped(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, request: TypedRequest, from: CommandRef, now = Date.now()) {
  const command: TypedCommand = { ...request, chatId: from.chatId, messageId: from.messageId, at: now }
  const waiting = state.typed
  if (request.kind === 'clear') {
    // It goes at once, ahead of anything: a goal still on its way is given up.
    const typedGoal = waiting?.kind === 'goal' && waiting.typedAt !== undefined  // It may not show yet
    if (waiting?.kind === 'goal') {
      tell(botName, state, io, waiting, 'command_replaced', { command: commandName(waiting) })
      state.typed = undefined
      forgetGoalFile(botName)
    }
    const goal = goalOf(botName)
    if (goal?.state !== 'active' && !typedGoal) return tell(botName, state, io, from, 'goal_none')
    state.clearing = command
    return
  }
  if (waiting?.typedAt !== undefined) return tell(botName, state, io, from, 'command_busy', { command: commandName(waiting) })
  if (waiting) tell(botName, state, io, waiting, 'command_replaced', { command: commandName(waiting) })
  state.typed = command
}

/** A typed /compact with nothing to show yet: nothing may end the session or type into it. */
export const compacting = (state: BotState) => state.typed?.kind === 'compact' && state.typed.typedAt !== undefined

function confirmation(botName: string, command: TypedCommand): { key: string; vars?: Record<string, string> } | undefined {
  const since = command.typedAt!
  if (command.kind === 'compact') {
    const pin = readSessionPin(runDirFor(botName))
    const done = pin ? transcriptFacts(pin.transcriptPath).compaction : undefined
    if (!done || done.at < since) return
    return done.pre !== undefined && done.post !== undefined
      ? { key: 'compact_done', vars: { sizes: `${tokensText(done.pre)} → ${tokensText(done.post)}` } }
      : { key: 'compact_done_unsized' }
  }
  const goal = goalOf(botName)
  if (!goal || goal.at < since) return
  if (command.kind === 'clear') return goal.state === 'cleared' ? { key: 'goal_cleared' } : undefined
  // The condition too: a goal that was already active writes newer records.
  return goal.state !== 'cleared' && goalText(goal.condition ?? '') === command.text ? { key: 'goal_set' } : undefined
}

const SLOTS = ['clearing', 'typed'] as const

/** Answer what the transcript now shows, and give up what has had its 10 minutes. */
export function settleTyped(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, now = Date.now()) {
  for (const slot of SLOTS) {
    const command = state[slot]
    if (!command) continue
    const vars = { command: commandName(command) }
    if (command.typedAt !== undefined) {
      const done = confirmation(botName, command)
      if (done) {
        if (command.kind === 'goal' && existsSync(goalFile(botName))) {
          log(`[${botName}] The goal is set, but its prompt hook never took goal.json: the bot was not told to report it`)
        }
        tell(botName, state, io, command, done.key, done.vars)
      }
      else if (now - command.typedAt >= COMMAND_TIMEOUT_MS) tell(botName, state, io, command, 'command_unconfirmed', vars)
      else continue
    } else if (command.dueAt !== undefined && now - command.dueAt >= COMMAND_TIMEOUT_MS) {
      tell(botName, state, io, command, 'command_not_typed', vars)
    } else continue
    if (command.kind === 'goal') forgetGoalFile(botName)
    state[slot] = undefined
  }
}

/** The session is over: what it has not been seen to do, it has not done. */
export function dropTyped(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>) {
  settleTyped(botName, state, io)  // It may just have done it
  for (const slot of SLOTS) {
    const command = state[slot]
    if (!command) continue
    state[slot] = undefined
    if (command.kind === 'goal') forgetGoalFile(botName)
    tell(botName, state, io, command, 'command_lost', { command: commandName(command) })
  }
}

/**
 * Type what is due: "/goal clear" at once, also in the middle of a turn; the
 * others once the turn that carried them has ended, whatever helpers it left.
 * One line a tick. Returns whether it typed or tried to.
 */
export async function typeDue(botName: string, state: BotState, io: MonitorIO, i: TickInput): Promise<boolean> {
  const slot = SLOTS.find(slot => {
    const c = state[slot]
    if (!c || c.typedAt !== undefined) return false
    if (c.kind === 'clear' || (i.turnEndedAt !== undefined && i.turnEndedAt >= c.at)) c.dueAt ??= i.now
    return c.dueAt !== undefined && i.now >= (c.retryAt ?? 0)
  })
  const command = slot && state[slot]
  if (!command || !io.typeCommand || i.screen !== null) return false
  const line = lineOf(command)
  let result = 'not-now'
  const typedAt = Date.now()
  try {
    // Before the typing: the prompt hook runs as soon as Enter is pressed.
    if (command.kind === 'goal') writePrivateFile(goalFile(botName), JSON.stringify({ line, chat_id: command.chatId }))
    const id = io.listScreenIds()?.find(id => listsScreen([id], botName))
    if (id) result = await io.typeCommand(id, line)
  } catch (err: any) {
    log(`[${botName}] Could not type ${commandName(command)}: ${err.message}`)
  }
  if (result === 'sent') {
    command.typedAt = typedAt
    log(`[${botName}] Typed ${commandName(command)} into the session`)
  } else {
    command.retryAt = Date.now() + COMMAND_RETRY_MS
    if (command.kind === 'goal') forgetGoalFile(botName)
  }
  return true
}
