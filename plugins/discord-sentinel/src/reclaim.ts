// After a session ends: taking the bot back, or starting it again.

import { existsSync, rmSync, renameSync } from 'fs'
import { join } from 'path'
import { REJECTED_PIN } from './claude/conversation.ts'
import { spawnSession } from './claude/launch.ts'
import { discardWakeFile } from './claude/wake-text.ts'
import { takeCommandRequest, changesText, answerCommand, handleCommandRequest, answerLater } from './commands.ts'
import { carryOutTake, defaultTakeDeps } from './take.ts'
import { notifyOwner } from './discord-api.ts'
import { log } from './log.ts'
import { refreshIdlePresence } from './presence.ts'
import { publishStatus } from './status-file.ts'
import { renderMessage } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import { notifyBot } from './notify.ts'
import { runDirFor, ensurePrivateDir, RUN_DIR, writePrivateFile } from './paths.ts'
import { settleProject } from './projects.ts'
import { honourRequests, announceHonoured } from './requests.ts'
import { type BotState, bots, isNotesWake, resetSessionState, MAX_RECLAIM_ATTEMPTS, markLaunched } from './state.ts'
import { FATAL_FAILURES } from './tick.ts'
import { dropTyped } from './typed-command.ts'
import { trackUsage } from './usage.ts'
import { consumeTakeLost, noteTakeLost, readTaken, returnOnDisk, settleTake, takenDisplayName } from './taken.ts'
import { lostNoteWake, endUnwantedSession } from './wake.ts'

function restorePin(botName: string) {
  const runDir = runDirFor(botName)
  if (!existsSync(join(runDir, REJECTED_PIN))) return
  try {
    renameSync(join(runDir, REJECTED_PIN), join(runDir, 'session.json'))
    log(`[${botName}] The fresh session never became ready — keeping the earlier conversation pinned`)
  } catch (err: any) {
    log(`[${botName}] Could not restore the pin: ${err.message}`)
  }
}

/** The session is over: take the gateway back. */
export async function reclaimBot(
  botName: string,
  state: BotState,
  io: MonitorIO,
  notify?: string,
  failure?: { type: string; wakePending: boolean },  // Recorded, and not yet reported
  ended: { forNew?: boolean; forContinue?: boolean } = {},  // What the session was ended for
) {
  log(`[${botName}] Session ended — reclaiming gateway (idle mode)`)
  // Before the requests below can change the pin, and the reset forgets when the session began.
  trackUsage(botName, state, { force: true })
  discardWakeFile(botName)
  // Notes still in delivery: no turn of this session ended cleanly.
  const lostNotes = state.noteLaunch ?? state.typedNote?.wake
  // Notes the launch itself carried: not those typed into a session later.
  const launchNotes = state.noteReceiptAt === undefined ? state.noteLaunch : undefined
  rmSync(join(runDirFor(botName), 'note.txt'), { force: true })
  const reportNotes = !state.endReported && !failure
  // A note wake is never reported as a lost DM.
  if (notify === 'wake_lost' && (launchNotes || (state.pendingWake && isNotesWake(state.pendingWake)))) notify = undefined
  if (state.freshRetried && state.readyAt === undefined) restorePin(botName)
  // Before the reset below forgets the one, and another launch removes the other.
  // A /compact or /goal still on its way, before the requests below replace the pin it is confirmed by.
  if (io.isRegistered(botName, state)) dropTyped(botName, state, io)
  const owed = state.pendingCommand
  const owedTake = state.pendingTake
  // A take a crash left half done is finished before the bot's files are read by anything else.
  const settledTake = settleTake(botName)
  if (settledTake.repaired && 'was' in settledTake) noteTakeLost(botName, settledTake.was)
  const lostTake = consumeTakeLost(botName)
  if (lostTake && !notify) notify = 'take_lost'
  const unread = takeCommandRequest(botName, io.ownerId?.())
  const honoured = honourRequests(botName, state.config, ended, io.claudeDir)
  // The configuration may have changed during the session: an idle bot is always settled.
  const settled = settleProject(botName, state.config)
  resetSessionState(state)
  state.status = 'idle'
  if (!io.isRegistered(botName, state)) return
  if (failure) {
    const urgent = failure.wakePending || FATAL_FAILURES.includes(failure.type)
    // Not failureKey: those messages speak of a session that is still there.
    notifyBot(botName, state, 'failure_exited', io, { urgent, type: failure.type })
  }
  if (lostNotes) lostNoteWake(botName, state, io, lostNotes, reportNotes)
  if (notify === 'take_lost' && lostTake) notifyBot(botName, state, notify, io, { urgent: true, vars: { name: takenDisplayName(lostTake.name) } })
  else if (notify) notifyBot(botName, state, notify, io)
  await io.connect(botName, state)
  // Said once the bot is back: the next message is the first of a new conversation, or of another project.
  announceHonoured(botName, state, honoured, io)
  if (settled.removed) notifyBot(botName, state, 'project_removed', io, { urgent: true, vars: { project: settled.removed } })
  if (owed) {
    const moved = honoured.reset || honoured.continued?.ok || honoured.switched?.ok || settled.removed
    const vars = { label: state.config.label, changes: changesText(owed.saved), where: moved ? '' : ' in the same conversation' }
    answerCommand(botName, state, io, owed, renderMessage('setting_applied', vars))
  }
  if (owedTake) {
    answerLater(botName, state, io, owedTake.ref, carryOutTake(botName, state, owedTake, io.take ?? defaultTakeDeps(() => bots)).then(out => {
      publishStatus()
      refreshIdlePresence(botName, state)
      return out.text
    }))
  }
  if (unread) handleCommandRequest(botName, state, io, unread, false)

  // Bounded retry: if reclaim keeps firing without ever transitioning to a
  // healthy 'idle' (login succeeded) or 'active' (session retook the lock),
  // we're stuck in a tight loop. Exit so launchd/systemd restarts us clean.
  // connectBot resets reclaimAttempts on successful login. The lock-monitor's
  // hand-off branch also resets it. So this only counts true failures.
  state.reclaimAttempts = (state.reclaimAttempts ?? 0) + 1
  if (state.reclaimAttempts >= MAX_RECLAIM_ATTEMPTS) {
    log(`[${botName}] Reclaim loop exhausted after ${state.reclaimAttempts} attempts — crash-restarting daemon`)
    try {
      await notifyOwner(`⚠️ Discord Sentinel: ${state.config.label} stuck in gateway-reclaim loop after ${state.reclaimAttempts} attempts. Crash-restarting daemon (KeepAlive will respawn).`)
    } catch {}
    setTimeout(() => process.exit(1), 1000)
  }
}

/**
 * The pinned conversation could not be resumed: drop the pin and launch again
 * with the same waking DM or notes. The gateway stays released.
 */
export async function respawnFresh(botName: string, state: BotState, io: MonitorIO) {
  if (!io.isRegistered(botName, state)) return reclaimBot(botName, state, io)
  // A copy that would not start is never replaced by an empty conversation in the owner's folder.
  const taken = readTaken(botName)
  if (taken) {
    log(`[${botName}] The copy of the taken session ended before it was ready — returning to the bot's own conversation`)
    returnOnDisk(botName)
    noteTakeLost(botName, taken)
    return reclaimBot(botName, state, io, 'take_lost')
  }
  log(`[${botName}] Pinned session ended before it was ready — launching a fresh one`)
  const wake = state.pendingWake ?? state.noteLaunch
  state.status = 'spawning'
  let launched: Awaited<ReturnType<typeof spawnSession>> = null
  let startedAt = 0
  try {
    const runDir = runDirFor(botName)
    ensurePrivateDir(RUN_DIR)
    ensurePrivateDir(runDir)
    const pinPath = join(runDir, 'session.json')
    if (existsSync(pinPath)) renameSync(pinPath, join(runDir, REJECTED_PIN))
    // The file has to be there: without it the next launch would use --continue.
    writePrivateFile(pinPath, '{}\n')
    startedAt = Date.now()
    launched = await (io.spawn ?? spawnSession)(botName, state.config, wake)
  } catch (err: any) {
    log(`[${botName}] Fresh launch failed: ${err.message}`)
  }

  if (launched) {
    if (!io.isRegistered(botName, state)) {
      restorePin(botName)
      return endUnwantedSession(botName, state)
    }
    markLaunched(state, startedAt, launched.resume, wake, true)
    state.sessionPid = launched.pid
    return
  }
  state.freshRetried = true  // So that reclaiming restores the pin
  await reclaimBot(botName, state, io, 'wake_lost')
}
