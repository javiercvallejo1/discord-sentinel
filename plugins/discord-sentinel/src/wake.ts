// Waking a bot, for a DM or for due notes.

import { existsSync, renameSync } from 'fs'
import { join } from 'path'
import { continueConversation, nextConversationText } from './claude/conversation.ts'
import { spawnSession } from './claude/launch.ts'
import { type WakeMessage, discardWakeFile, type NotesWake } from './claude/wake-text.ts'
import {
  parseIdleCommand,
  isOwnerCommand,
  runOwnerCommand,
  answerCommand,
  changesText,
  answerNotes,
  startNewConversation,
} from './commands.ts'
import { DM_CHANNEL_RE, rememberDmChannel, knownDmChannel, lookUpDmChannel } from './dm-channel.ts'
import { killSession, getLockPath } from './locks.ts'
import { log, DAY_MS, HOUR_MS } from './log.ts'
import { renderMessage } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import {
  notesDirFor,
  NOTE_RETRY_AFTER_MS,
  NOTE_ATTEMPTS,
  rearmNote,
  NOTE_PREVIEW,
  noteDueText,
  repeatText,
  noteWhat,
  pendingNotes,
  noteGate,
  notesForOneWake,
} from './notes.ts'
import { notifyBot } from './notify.ts'
import { SENTINEL_DIR, mtimeOf } from './paths.ts'
import { refreshIdlePresence } from './presence.ts'
import {
  settleProject,
  projectNames,
  cleanProjectText,
  switchProject,
  SWITCH_FAILED_REASONS,
  resolveProject,
  isDirectory,
} from './projects.ts'
import { continueNotice } from './requests.ts'
import { type BotState, bots, markLaunched, resetSessionState } from './state.ts'
import { type TakeDeps, type TakeRequest, backAsleep, defaultTakeDeps, leaveTake, parseTake, takeAsleep } from './take.ts'
import { consumeTakeLost, settleTake, takenDisplayName } from './taken.ts'
import { publishStatus } from './status-file.ts'
import { WAKE_PENDING_MS } from './tick.ts'
import { type TypedRequest, asleepAnswer, requestTyped } from './typed-command.ts'

// ── Waking ─────────────────────────────────────────────────────────────────────
const SPAWN_COOLDOWN_MS = 15_000

/** The waking DM, from the gateway payload: it needs no request that could fail. */
export function wakeFromPayload(data: any): WakeMessage {
  const earlier = data.referenced_message
  // 19 is a reply; one whose target was deleted arrives with referenced_message null.
  const replyTo: WakeMessage['replyTo'] = typeof earlier?.id === 'string'
    ? {
        messageId: earlier.id,
        author: earlier.author?.username ?? 'unknown',
        fromBot: earlier.author?.bot === true,
        ts: earlier.timestamp ?? 'unknown',
        content: earlier.content ?? '',
        attachmentCount: earlier.attachments?.length ?? 0,
      }
    : data.type === 19 ? 'unavailable' : undefined
  return {
    chatId: data.channel_id,
    messageId: data.id,
    author: data.author.username,
    content: data.content ?? '',
    attachmentCount: data.attachments?.length ?? 0,
    ...(replyTo ? { replyTo } : {}),
  }
}

/** What handling a DM does beyond files and processes. Tests replace it. */
export interface WakeIO extends Pick<MonitorIO, 'notify' | 'connect' | 'isRegistered' | 'take'> {
  reply: (data: any, text: string) => Promise<void>
  disconnect: (botName: string, state: BotState) => Promise<void>
  spawn: typeof spawnSession
  claudeDir?: string  // Where the saved conversations are (tests)
}

/** A bot a restart would cost a DM: its session is starting, or has not answered, or an answer to a command is owed. */
export function wakingBot(states: Map<string, BotState>): string | undefined {
  for (const [name, s] of states) {
    // A typed note: a restart now would type it again.
    const delivering = s.typedNote || (s.noteReceiptAt !== undefined && Date.now() - s.noteReceiptAt < WAKE_PENDING_MS)
    if (s.status === 'spawning' || s.pendingWake || s.pendingCommand || s.pendingTake || s.typed || s.clearing || delivering) return name
  }
  return undefined
}

/** The owner DMed an idle bot: start its session and hand it the message. */
export async function handleWake(botName: string, state: BotState, data: any, io: WakeIO, now = Date.now()) {
  if (state.status !== 'idle') return

  // Best-effort: a reply that fails changes nothing else.
  const say = async (text: string) => {
    try {
      await io.reply(data, text)
    } catch (err: any) {
      log(`[${botName}] Could not answer a DM: ${err.message}`)
    }
  }
  // state.config, not the config the client was created with: bots.json may have
  // been reloaded since.
  const answer = (key: string, vars: Record<string, string> = {}) =>
    say(renderMessage(key, { label: state.config.label, ...vars }))

  // These start no session, so they neither start the wake cooldown nor wait for it.
  const command = parseIdleCommand(data.content ?? '')
  let goal: TypedRequest | undefined  // "/goal <text>": a wake with the text, then the goal is set
  if (command?.name === 'back') {
    const back = backAsleep(botName, state)
    publishStatus()
    refreshIdlePresence(botName, state)
    return say(back.text)
  }
  // "/take <n>" answers at once; "/take <n> text" is a wake with the text, once the bot is on the copy.
  let takeRequest: Exclude<TakeRequest, { kind: 'usage' }> | undefined
  const takeDeps = io.take ?? defaultTakeDeps(() => bots)
  if (command?.name === 'take') {
    const asked = parseTake(command.rest)
    if (asked.kind === 'usage' || !asked.text) {
      const took = await takeAsleep(botName, state, asked, takeDeps)
      publishStatus()
      refreshIdlePresence(botName, state)
      return say(took.text)
    }
    takeRequest = asked
  }
  if (command && isOwnerCommand(command.name) && command.name !== 'take') {
    const result = runOwnerCommand(botName, state, command.name, command.rest)
    if ('answer' in result) return say(result.answer)
    if ('later' in result) {
      const text = await result.later.catch(err => {
        log(`[${botName}] A command failed: ${err.message}`)
        return renderMessage('command_failed', { label: state.config.label })
      })
      return say(text)
    }
    if ('saved' in result) return answer('setting_saved', { changes: changesText(result.saved) })
    if (result.typed.kind !== 'goal') return say(asleepAnswer(botName, state.config.label, result.typed))
    goal = result.typed
  }
  if (command?.name === 'sleep') return answer('already_idle')
  if (command?.name === 'notes') return answerNotes(botName, state, data, command.rest, io)
  // These are about the bot's own conversation: on a take, the take is left first.
  const sayAfterLeaving = async (left: { note: string }, key: string, vars: Record<string, string> = {}) =>
    say([left.note, renderMessage(key, { label: state.config.label, ...vars })].filter(Boolean).join('\n'))
  if (command?.name === 'new' && !command.rest) {
    const left = leaveTake(botName, state)
    if (!left.ok) return say(left.note)
    const reset = startNewConversation(botName)
    publishStatus()
    return sayAfterLeaving(left, reset ? 'new_done' : 'new_failed')
  }
  const carryOnElsewhere = () => continueConversation(botName, state.config, SENTINEL_DIR, io.claudeDir)
  if (command?.name === 'continue' && !command.rest) {
    const left = leaveTake(botName, state)
    if (!left.ok) return say(left.note)
    const continued = carryOnElsewhere()
    publishStatus()
    return sayAfterLeaving(left, ...continueNotice(continued))
  }

  // "/project": a list, a refusal or a switch answer at once; "/project <name> text" is a wake in that project.
  let switchTo: string | null = null
  let wakeText = takeRequest ? takeRequest.text : command?.rest ?? ''
  if (command?.name === 'project') {
    const where = settleProject(botName, state.config)
    const names = projectNames(where.projects).join(', ')
    const [, wanted = '', after = ''] = command.rest.match(/^(\S*)\s*([\s\S]*)$/) ?? []
    if (!wanted) {
      return answer(Object.keys(where.projects).length ? 'project_list' : 'project_none', { project: where.name, path: where.folder, names })
    }
    const target = projectNames(where.projects).find(n => n === wanted.toLowerCase())
    if (!target) return answer('project_unknown', { name: cleanProjectText(wanted), names })
    if (after) {
      switchTo = target
      wakeText = after
    } else {
      const left = leaveTake(botName, state)
      if (!left.ok) return say(left.note)
      const moved = switchProject(botName, target, state.config)
      publishStatus()
      refreshIdlePresence(botName, state)
      if (!moved.ok) return sayAfterLeaving(left, 'project_failed', { project: target, reason: SWITCH_FAILED_REASONS[moved.reason], current: moved.current })
      const here = resolveProject(botName, state.config)
      return sayAfterLeaving(left, 'project_switched', { project: here.name, path: here.folder, conversation: nextConversationText(botName, state.config) })
    }
  }

  // A take that cannot go on is ended before anything launches: the message is not passed to another conversation.
  const settled = settleTake(botName)
  if (settled.repaired && 'was' in settled) {
    publishStatus()
    return answer('take_lost', { name: takenDisplayName(settled.was.name) })
  }
  // A named project whose folder is gone is never launched, and that starts no cooldown.
  if (!switchTo && !settled.taken) {
    const here = resolveProject(botName, state.config)
    if (here.named && !isDirectory(here.folder)) return answer('project_missing', { project: here.name, path: here.folder })
  }

  if (state.lastWakeAt !== undefined && now - state.lastWakeAt < SPAWN_COOLDOWN_MS) {
    if (state.cooldownAnswered) return
    state.cooldownAnswered = true
    await answer('wake_cooldown')
    return
  }

  // The commands below are about the bot's own conversation: on a take, it is left first.
  // What is said once the bot is marked as starting: nothing may wait between the checks above and that mark.
  const afterwards: string[] = []
  if (command?.name === 'new' || command?.name === 'continue' || switchTo) {
    const left = leaveTake(botName, state)
    if (!left.ok) return say(left.note)
    if (left.note) afterwards.push(left.note)
  }
  // "/new text" is a wake with `text` on a new conversation. If the conversation
  // cannot be replaced the owner is told, and nothing else happens: no wake, no cooldown.
  if (command?.name === 'new' && !startNewConversation(botName)) return answer('new_failed')
  // "/continue text" likewise, on the folder's other conversation; with none, or on failure, no wake.
  if (command?.name === 'continue') {
    const continued = carryOnElsewhere()
    if (!continued.ok) return answer(...continueNotice(continued))
  }
  if (switchTo) {
    const moved = switchProject(botName, switchTo, state.config)
    publishStatus()
    if (!moved.ok) return answer('project_failed', { project: switchTo, reason: SWITCH_FAILED_REASONS[moved.reason], current: moved.current })
  }
  // "/take <n> text": the bot goes onto the copy, and the text wakes it there.
  if (takeRequest) {
    const took = await takeAsleep(botName, state, takeRequest, takeDeps)
    publishStatus()
    refreshIdlePresence(botName, state)
    if (!took.ok) return say(took.text)
    afterwards.push(took.text)
  }
  state.lastWakeAt = now
  state.cooldownAnswered = false

  state.status = 'spawning'
  publishStatus()
  // Where a later note wake writes to. Nothing here may wait.
  if (DM_CHANNEL_RE.test(data.channel_id)) rememberDmChannel(botName, state, data.channel_id, data.author.id)

  try {
    const wake = wakeFromPayload(command ? { ...data, content: wakeText } : data)
    for (const text of afterwards) await say(text)
    await answer('wake_ack')
    log(`[${botName}] DM from ${wake.author} — spawning session`)

    // MUST disconnect BEFORE spawning. With async sleep (non-blocking),
    // discord.js processes "kicked off" events and auto-reconnects, creating
    // a reconnection war with Claude's discord plugin. Disconnecting first
    // (client.destroy()) prevents auto-reconnect entirely.
    // The working hand-built version avoided this because Bun.sleepSync
    // blocked the event loop, preventing discord.js from reconnecting.
    await io.disconnect(botName, state)
    state.status = 'spawning' // Re-set after disconnectBot resets to 'idle'

    if (io.isRegistered(botName, state)) {
      // Taken before the launch: the session counts as ready once its hook
      // reports in after this moment, which can be before spawnSession returns.
      const startedAt = Date.now()
      const launched = await io.spawn(botName, state.config, wake)
      if (launched) {
        if (!io.isRegistered(botName, state)) return endUnwantedSession(botName, state)
        markLaunched(state, startedAt, launched.resume, wake)
        if (goal) requestTyped(botName, state, io, goal, { chatId: data.channel_id, messageId: data.id }, startedAt)
        state.sessionPid = launched.pid
        publishStatus()
        return
      }
    }
  } catch (err: any) {
    log(`[${botName}] Spawn error: ${err.message}`)
  }

  // No session came up. Leave 'spawning' first, or connectBot's guard returns
  // at once and the bot stays offline until the daemon restarts.
  state.status = 'idle'
  discardWakeFile(botName)
  // The bot may have been removed from bots.json during the spawn: a client for
  // it would belong to nobody.
  if (!io.isRegistered(botName, state)) return
  const lostTake = consumeTakeLost(botName)
  if (lostTake) notifyBot(botName, state, 'take_lost', io, { urgent: true, vars: { name: takenDisplayName(lostTake.name) } })
  else notifyBot(botName, state, 'wake_lost', io)
  if (goal) answerCommand(botName, state, io, { chatId: data.channel_id, messageId: data.id }, renderMessage('command_lost', { label: state.config.label, command: '/goal' }))
  if (!state.client) {
    log(`[${botName}] Spawn failed — reclaiming gateway`)
    await io.connect(botName, state)
  }
}

/**
 * A session ended, or never came up, before it dealt with the notes it was
 * woken for. Their files stay, so they are delivered again, until a note has failed NOTE_ATTEMPTS times and is set aside.
 * `report`: say so, unless another notice already reports this death.
 */
export function lostNoteWake(botName: string, state: BotState, io: Pick<MonitorIO, 'notify'>, wake: NotesWake, report = true) {
  state.noteAttempts ??= new Map()
  let kept = 0
  const setAside: string[] = []
  for (const { id } of wake.notes) {
    const path = join(notesDirFor(botName), `${id}.json`)
    if (!existsSync(path)) {  // Cancelled meanwhile
      state.noteAttempts.delete(id)
      continue
    }
    const attempts = (state.noteAttempts.get(id) ?? 0) + 1
    state.noteAttempts.set(id, attempts)
    state.noteRetryAt = Date.now() + NOTE_RETRY_AFTER_MS
    if (attempts >= NOTE_ATTEMPTS) {
      const next = rearmNote(botName, state, id)
      if (next) {
        const what = Array.from(next.text).slice(0, NOTE_PREVIEW).join('').replaceAll('\n', ' ')
        const when = `${noteDueText(next.due, Date.now())}${repeatText(next)}`
        notifyBot(botName, state, 'note_repeat_given_up', io, { urgent: true, vars: { what, when } })
        continue
      }
      try {
        renameSync(path, `${path}.failed`)
        state.noteAttempts.delete(id)
        setAside.push(`${id}.json.failed`)
        continue
      } catch (err: any) {
        log(`[${botName}] Could not set note ${id} aside: ${err.message}`)
      }
    }
    kept++
  }
  // "It will try again" only when something is left to try.
  if (report && kept) notifyBot(botName, state, 'note_wake_lost', io, { urgent: true, vars: { what: noteWhat(wake.notes) } })
  for (const name of setAside) notifyBot(botName, state, 'note_given_up', io, { urgent: true, vars: { name } })
}

/**
 * The notes this bot could be woken with now. Undefined when none is due, a
 * limit holds them back, or the channel to write to is not yet known.
 */
export function noteWakeNow(botName: string, state: BotState, io: MonitorIO): NotesWake | undefined {
  const now = Date.now()
  const carried = new Set(state.noteLaunch?.notes.map(n => n.id))
  const due = pendingNotes(botName).filter(n => n.due <= now && !carried.has(n.id) && now >= (state.noteNext?.get(n.id) ?? 0))
  const owner = io.ownerId?.()
  if (!due.length || !owner || !io.spawn || !io.disconnect || !io.isRegistered(botName, state)) return
  const gate = noteGate(state.noteWakes ?? [], now, state.noteRetryAt)
  if (gate === 'limit' && now - (state.notesHeldAt ?? 0) >= HOUR_MS) {
    state.notesHeldAt = now
    notifyBot(botName, state, 'notes_held', io, { urgent: true })
  }
  if (gate !== 'open') return
  const chatId = knownDmChannel(botName, state, owner)
  if (!chatId) {
    lookUpDmChannel(botName, state, io, owner)
    return
  }
  return { kind: 'notes', chatId, notes: notesForOneWake(due) }
}

/**
 * Start a session for notes, as a DM does. From the caller's look at the bot to
 * 'spawning' nothing waits: a DM finds the bot idle, or this wake, never both.
 */
export async function wakeForNotes(botName: string, state: BotState, io: MonitorIO, wake: NotesWake) {
  const now = Date.now()
  // A note never lands in a taken conversation: the bot returns first, and delivers it in its own.
  const left = leaveTake(botName, state)
  if (!left.ok) {
    state.noteRetryAt = now + NOTE_RETRY_AFTER_MS
    return
  }
  state.status = 'spawning'
  state.noteWakes = [...(state.noteWakes ?? []).filter(at => now - at < DAY_MS), now]
  publishStatus()

  try {
    if (left.note) {
      try { await io.notify(left.note, state.config) } catch (err: any) { log(`[${botName}] Notification failed: ${err.message}`) }
    }
    try {
      await io.notify(renderMessage('note_wake', { label: state.config.label, what: noteWhat(wake.notes) }), state.config)
    } catch (err: any) {
      log(`[${botName}] Notification failed: ${err.message}`)
    }
    log(`[${botName}] ${wake.notes.length} note(s) due — spawning session`)

    // Before the launch, as for a DM: see handleWake.
    await io.disconnect!(botName, state)
    state.status = 'spawning'

    if (io.isRegistered(botName, state)) {
      const startedAt = Date.now()
      const launched = await io.spawn!(botName, state.config, wake)
      if (launched) {
        if (!io.isRegistered(botName, state)) return endUnwantedSession(botName, state)
        markLaunched(state, startedAt, launched.resume, wake)
        state.sessionPid = launched.pid
        publishStatus()
        return
      }
    }
  } catch (err: any) {
    log(`[${botName}] Spawn error: ${err.message}`)
  }

  state.status = 'idle'  // First, or connectBot's guard returns at once
  discardWakeFile(botName)
  if (!io.isRegistered(botName, state)) return
  lostNoteWake(botName, state, io, wake)
  if (!state.client) {
    log(`[${botName}] Spawn failed — reclaiming gateway`)
    await io.connect(botName, state)
  }
}

/** A session came up for a bot that has since been removed: nothing would watch it. */
export function endUnwantedSession(botName: string, state: BotState) {
  log(`[${botName}] Removed from bots.json during the launch — ending the new session`)
  killSession(botName)
  discardWakeFile(botName)
  resetSessionState(state)
  state.status = 'idle'
}

/** Take over a session found running at start-up. It is never expected to report ready. */
export function adoptSession(botName: string, state: BotState) {
  // The lock monitor needs a start time; the lock gives it.
  const startedAt = state.sessionStartedAt ?? mtimeOf(getLockPath(botName)) ?? Date.now()
  resetSessionState(state)
  state.status = 'active'
  state.sessionStartedAt = startedAt
  state.failureHandledAt = Date.now()  // Reported by the daemon that saw them, or old news
}
