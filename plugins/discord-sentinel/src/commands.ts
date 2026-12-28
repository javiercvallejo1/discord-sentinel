// The owner's commands and their answers.

import { readFileSync, statSync, rmSync } from 'fs'
import { join } from 'path'
import { type SettingKey, parseSettingValue, saveBotSetting } from './bot-settings.ts'
import { readSessionPin, resetConversation } from './claude/conversation.ts'
import { defaultSessionsDeps, sessionsAnswer } from './claude/open-sessions.ts'
import { watchOff, watchOn } from './sessions-watch.ts'
import { transcriptFacts, type TranscriptFacts } from './claude/transcript.ts'
import type { CommandRef } from './discord-api.ts'
import { DM_CHANNEL_RE } from './dm-channel.ts'
import { log } from './log.ts'
import { renderMessage, agoText } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import { readNotes, noteDueText, clearNotes, notesList } from './notes.ts'
import { runDirFor } from './paths.ts'
import { resolveProject, cleanProjectText } from './projects.ts'
import { type BotConfig, type BotState, bots } from './state.ts'
import { publishStatus } from './status-file.ts'
import { refreshIdlePresence } from './presence.ts'
import { goalHolds, type TickInput, IDLE_TRANSCRIPT_SLACK_MS, SETTINGS_IDLE_MS } from './tick.ts'
import { type TypedRequest, typedRequest, requestTyped, asleepAnswer, goalReport, goalStatusLine } from './typed-command.ts'
import { updateAnswer } from './update.ts'
import { usageAnswer } from './usage.ts'
import type { WakeIO } from './wake.ts'
import { type PendingTake, type TakeRequest, carryOutTake, defaultTakeDeps, parseTake, refuseTakeNow } from './take.ts'

// ── Owner commands ────────────────────────────────────────────────────────────
// Answered by the daemon, whether the bot is asleep or awake. bot-hook.sh keeps
// the same list: for an awake bot it leaves them in run/<bot>/command.json.
const OWNER_COMMANDS = { '/model': 'model', '/effort': 'effort', '/status': 'status', '/help': 'help', '/compact': 'compact', '/goal': 'goal', '/sessions': 'sessions', '/take': 'take', '/back': 'back', '/usage': 'usage', '/update': 'update' } as const
type OwnerCommand = typeof OWNER_COMMANDS[keyof typeof OWNER_COMMANDS]
export const isOwnerCommand = (name: string): name is OwnerCommand => (Object.values(OWNER_COMMANDS) as string[]).includes(name)

// The answer to /help, in this order: a line for every command of IDLE_COMMANDS but the alias /projects.
const HELP_LINES: Record<Exclude<keyof typeof IDLE_COMMANDS, '/projects'>, string> = {
  '/status': 'what the bot is doing, its model, context and pending notes',
  '/model': 'show or change the model, e.g. /model sonnet',
  '/effort': 'show or change the effort, e.g. /effort high',
  '/new': 'start a new conversation',
  '/continue': 'pick up the most recent other conversation in this folder',
  '/compact': 'shorten the conversation by summarizing it',
  '/goal': 'work until a goal is met: /goal <text>; /goal shows it, /goal clear ends it',
  '/project': 'list the projects, or switch with /project <name>',
  '/sessions': 'list your own open sessions on this computer; /sessions on tells you when one waits for you',
  '/take': 'carry on with one of them here: /take <number>',
  '/back': "return to the bot's own conversation",
  '/notes': 'list pending notes; /notes clear cancels them',
  '/usage': 'tokens each bot used today and this week',
  '/update': 'install the newest version of the sentinel',
  '/sleep': 'end the session',
  '/help': 'this list',
}

/** The answer to /help. /project is listed only for a bot that has projects. */
function helpText(botName: string, config: BotConfig): string {
  const projects = Object.keys(resolveProject(botName, config).projects).length > 0
  return [
    `**${config.label}** takes these commands:`,
    ...Object.entries(HELP_LINES)
      .filter(([command]) => command !== '/project' || projects)
      .map(([command, what]) => `\`${command}\` ${what}`),
    'Anything else you send is a normal message to the bot.',
  ].join('\n')
}

type SavedSettings = Partial<Record<SettingKey, string | null>>
/** A command of an awake bot's owner. `at` is the time of the file, epoch ms. */
export interface CommandRequest extends CommandRef {
  at: number
  text: string
}
export type PendingCommand = CommandRequest & { saved: SavedSettings }
export type Activity = 'working' | 'idle' | 'waiting on background work'

const COMMAND_FILE_MAX = 64 * 1024  // Far more than 2000 characters take
const SETTINGS_WAIT_MS = 10 * 60_000  // Without an idle moment by then, the setting waits for the next session

const settingText = (key: string, value: string | null) => `${key} ${value ? `\`${value}\`` : "Claude Code's default"}`
export const changesText = (saved: SavedSettings) => Object.entries(saved).map(([key, value]) => settingText(key, value!)).join(', ')

/** Read and remove run/<bot>/command.json. Undefined when there is none, or it is not a command of the owner. */
export function takeCommandRequest(botName: string, ownerId: string | undefined): CommandRequest | undefined {
  const path = join(runDirFor(botName), 'command.json')
  let stat: ReturnType<typeof statSync>
  try { stat = statSync(path) } catch { return }
  let why = 'it cannot be read'
  try {
    if (!stat.isFile() || stat.size > COMMAND_FILE_MAX) why = 'it is not a file of a command\'s size'
    else {
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      const id = (v: unknown): v is string => typeof v === 'string' && DM_CHANNEL_RE.test(v)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.text !== 'string') why = 'it is not a command'
      else if (!ownerId || raw.user_id !== ownerId) why = 'it is not from the owner'
      else if (!id(raw.chat_id) || !id(raw.message_id)) why = 'its ids are not Discord ids'
      else return { at: stat.mtimeMs, chatId: raw.chat_id, messageId: raw.message_id, text: raw.text }
    }
  } catch {
  } finally {
    try { rmSync(path, { recursive: true, force: true }) } catch {}
  }
  log(`[${botName}] Dropped command.json: ${why}`)
}

/**
 * The one place a command is run: an answer to give, or the setting it saved,
 * which the caller announces once it knows when the setting applies.
 */
export function runOwnerCommand(botName: string, state: BotState, name: OwnerCommand, rest: string): { answer: string } | { later: Promise<string> } | { saved: SavedSettings } | { typed: TypedRequest } {
  if (name === 'status') return { answer: statusText(botName, state) }
  if (name === 'help') return { answer: helpText(botName, state.config) }
  if (name === 'usage') return { later: usageAnswer() }
  if (name === 'update') return { later: updateAnswer() }
  if (name === 'sessions') {
    const arg = rest.trim().toLowerCase()
    if (arg === 'off') return { answer: watchOff() }
    if (arg === 'on') return { later: watchOn(botName, defaultSessionsDeps(), bot => bots.get(bot)?.config.label) }
    return { later: sessionsAnswer(botName) }
  }
  if (name === 'take' || name === 'back') return { answer: 'Not available yet.' }
  const { label } = state.config
  if (name === 'compact' || name === 'goal') {
    const asked = typedRequest(label, name, rest)
    if (asked === 'show') return { answer: goalReport(botName, label, state.status !== 'active') }
    return 'answer' in asked ? asked : { typed: asked }
  }
  const current = String(state.config[name] ?? '').toLowerCase() || null
  const say = (key: string, vars: Record<string, string> = {}) => ({ answer: renderMessage(key, { label, ...vars }) })
  if (!rest) return say(`${name}_usage`, { current: current ? `\`${current}\`` : "Claude Code's default" })
  const parsed = parseSettingValue(name, rest)
  if (!parsed) return say(`${name}_invalid`, { value: cleanProjectText(rest) })
  if (parsed.value === current) return say('setting_same', { setting: settingText(name, current) })
  if (!saveBotSetting(botName, name, parsed.value)) return say('setting_failed')
  // A wake before the watcher reloads bots.json must already use it.
  const config = { ...state.config }
  if (parsed.value === null) delete config[name]
  else config[name] = parsed.value
  state.config = config
  publishStatus()
  return { saved: { [name]: parsed.value } }
}

/** Tell the owner, in reply to the command. Not awaited, as notifyBot. */
export function answerCommand(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, to: CommandRef, text: string) {
  io.notify(text, state.config, { chatId: to.chatId, messageId: to.messageId })
    .catch(err => log(`[${botName}] Notification failed: ${err.message}`))
}

/** An answer that takes a moment. It must not hold up the monitor. */
export function answerLater(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, to: CommandRef, text: Promise<string>) {
  text.then(t => answerCommand(botName, state, io, to, t), err => {
    log(`[${botName}] A command failed: ${err.message}`)
    answerCommand(botName, state, io, to, renderMessage('command_failed', { label: state.config.label }))
  })
}

/** The bot is asleep: do the /take or /back, and answer it. */
export function carryOutTakeCommand(botName: string, state: BotState, io: Pick<MonitorIO, 'notify' | 'take'>, to: CommandRef, request: TakeRequest | 'back') {
  answerLater(botName, state, io, to, carryOutTake(botName, state, { request }, io.take ?? defaultTakeDeps(() => bots)).then(out => {
    publishStatus()
    refreshIdlePresence(botName, state)
    return out.text
  }))
}

/** Run a command a session's hook left. `awake`: that session is still there. */
export function handleCommandRequest(botName: string, state: BotState, io: Pick<MonitorIO, 'notify' | 'take'>, request: CommandRequest, awake: boolean) {
  const command = parseIdleCommand(request.text)
  if (!command || !isOwnerCommand(command.name)) return log(`[${botName}] Dropped command.json: not a command of the sentinel`)
  if (command.name === 'take' || command.name === 'back') {
    const asked = command.name === 'back' ? 'back' as const : parseTake(command.rest)
    if (!awake) return carryOutTakeCommand(botName, state, io, request, asked)
    const refusal = refuseTakeNow(botName, state, asked, Date.now())
    if (refusal) return answerCommand(botName, state, io, request, refusal)
    // A newer one replaces one that has not taken effect.
    state.pendingTake = { request: asked, ref: request, at: request.at }
    const words = asked !== 'back' && asked.kind !== 'usage' && asked.text ? renderMessage('take_later_text', {}) : ''
    return answerCommand(botName, state, io, request, renderMessage('take_later', { label: state.config.label, text: words }))
  }
  const result = runOwnerCommand(botName, state, command.name, command.rest)
  if ('answer' in result) return answerCommand(botName, state, io, request, result.answer)
  if ('later' in result) return answerLater(botName, state, io, request, result.later)
  if ('typed' in result) {
    if (awake) return requestTyped(botName, state, io, result.typed, request, request.at)
    return answerCommand(botName, state, io, request, asleepAnswer(botName, state.config.label, result.typed))
  }
  if (awake) state.pendingCommand = { ...request, saved: { ...state.pendingCommand?.saved, ...result.saved } }
  else answerCommand(botName, state, io, request, renderMessage('setting_saved', { label: state.config.label, changes: changesText(result.saved) }))
}

/** What the session is doing, or undefined when the files do not say. */
export function activityOf(i: TickInput): Activity | undefined {
  if (i.transcriptMtime === undefined) return undefined
  if (goalHolds(i)) return 'working'
  const stillSince = (end: number | undefined) => end !== undefined && i.transcriptMtime! <= end + IDLE_TRANSCRIPT_SLACK_MS
  if (stillSince(i.stoppedAt)) return 'idle'
  if (i.stoppedAt === undefined && stillSince(i.turnEndedAt)) return 'waiting on background work'
  return 'working'
}

/** The command's turn left background work behind, or the session has had no idle moment for long. */
export function settingHasToWait(i: TickInput, commandAt: number): boolean {
  const ended = i.turnEndedAt
  // A missing stopped-at also means a newer turn is under way: then an idle moment
  // may still come. The Stop hook writes turn-ended, then stopped-at: give it time.
  const pending = !goalHolds(i) && ended !== undefined && ended >= commandAt && i.stoppedAt === undefined &&
    !(i.promptedAt !== undefined && i.promptedAt > ended) &&
    (i.transcriptMtime === undefined || i.transcriptMtime <= ended + IDLE_TRANSCRIPT_SLACK_MS) &&
    i.now - ended >= SETTINGS_IDLE_MS
  return pending || i.now - commandAt >= SETTINGS_WAIT_MS
}

export const tokensText = (n: number) => n < 1000 ? String(n) : `${Math.round(n / 1000)}k`

/** The answer to /status. What is not known is left out. */
function statusText(botName: string, state: BotState, now = Date.now()): string {
  const { config } = state
  const lines = [`**${config.label}**`]
  if (state.status !== 'active') lines.push('Asleep')
  else {
    const since = state.sessionStartedAt === undefined ? '' : `, started ${agoText(now - state.sessionStartedAt)}`
    lines.push(`Awake${since}${state.activity ? ` · ${state.activity}` : ''}`)
  }
  const where = resolveProject(botName, config)
  if (where.taken) lines.push(`Session: a copy of "${where.taken.name}"`)
  else if (Object.keys(where.projects).length) lines.push(`Project: ${where.name}`)
  lines.push(`Model: ${config.model || "Claude Code's default"} · effort: ${config.effort || "Claude Code's default"}`)
  const pin = readSessionPin(runDirFor(botName))
  const { context, compaction } = pin ? transcriptFacts(pin.transcriptPath) : {} as TranscriptFacts
  if (context !== undefined) lines.push(`Context: ${tokensText(context)}`)
  if (compaction) {
    const { at, pre } = compaction
    lines.push(`Last compaction: ${agoText(now - at)}${pre === undefined ? '' : `, at ${tokensText(pre)}`}`)
  }
  const goal = goalStatusLine(botName)
  if (goal) lines.push(goal)
  const { notes } = readNotes(botName)
  if (notes.length) lines.push(`Notes: ${notes.length} pending, next ${noteDueText(Math.min(...notes.map(n => n.due)), now)}`)
  return lines.join('\n')
}

/**
 * Commands an owner can send a bot that is asleep. A command is its first word,
 * in any case, alone or followed by whitespace and more; `/newer` is not one.
 * Anything else, other /words too, wakes the bot.
 */
export const IDLE_COMMANDS = { ...OWNER_COMMANDS, '/new': 'new', '/continue': 'continue', '/sleep': 'sleep', '/project': 'project', '/projects': 'project', '/notes': 'notes' } as const

type IdleCommand = typeof IDLE_COMMANDS[keyof typeof IDLE_COMMANDS]

export function parseIdleCommand(content: string): { name: IdleCommand; rest: string } | null {
  const match = content.trim().match(/^(\/\S+)(?:\s+([\s\S]*))?$/)
  const name = match && (IDLE_COMMANDS as Record<string, IdleCommand>)[match[1].toLowerCase()]
  return name ? { name, rest: (match![2] ?? '').trim() } : null
}

/** resetConversation for an owner's command; false (and a log line) when the disk refuses. */
export function startNewConversation(botName: string): boolean {
  try {
    resetConversation(botName)
    return true
  } catch (err: any) {
    log(`[${botName}] Could not start a new conversation: ${err.message}`)
    return false
  }
}

/** "/notes" lists what is pending; "/notes clear" removes it. Neither starts a session. */
export async function answerNotes(botName: string, state: BotState, data: any, rest: string, io: Pick<WakeIO, 'reply'>) {
  const { label } = state.config
  let parts: string[]
  if (rest.toLowerCase() === 'clear') {
    const n = clearNotes(botName)
    publishStatus()
    const done = renderMessage('notes_cleared', { label, n: String(n) })
    parts = [n === 0 ? renderMessage('notes_none', { label }) : n === 1 ? done.replace('1 pending notes', '1 pending note') : done]
  } else {
    parts = notesList(label, readNotes(botName).notes)
  }
  try {
    for (const part of parts) await io.reply(data, part)
  } catch (err: any) {
    log(`[${botName}] Could not answer a DM: ${err.message}`)
  }
}
