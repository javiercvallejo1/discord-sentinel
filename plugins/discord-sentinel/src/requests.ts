// The /new, /continue and /project requests of an awake session, and honouring them.

import { existsSync, readdirSync, lstatSync, rmSync } from 'fs'
import { join } from 'path'
import {
  resetConversation,
  type ContinueResult,
  continueConversation,
  nextConversationText,
} from './claude/conversation.ts'
import { log } from './log.ts'
import { agoText, renderMessage } from './messages.ts'
import type { MonitorIO } from './monitor.ts'
import { notifyBot } from './notify.ts'
import { runDirFor, mtimeOf, SENTINEL_DIR } from './paths.ts'
import { refreshIdlePresence } from './presence.ts'
import {
  parseProjects,
  PROJECT_NAME_RE,
  type SwitchResult,
  switchProject,
  settleProject,
  projectNames,
  cleanProjectText,
  resolveProject,
  readCurrentProject,
  SWITCH_FAILED_REASONS,
} from './projects.ts'
import type { BotConfig, BotState } from './state.ts'
import { readTaken, returnOnDisk, takenDisplayName } from './taken.ts'

/**
 * Carry out a `new` request: reset the conversation and remove the request,
 * whatever happens, so that it is answered once. False when the reset failed.
 */
function honourNewRequest(botName: string): boolean {
  try {
    resetConversation(botName)
    return true
  } catch (err: any) {
    log(`[${botName}] Could not start a new conversation: ${err.message}`)
    return false
  } finally {
    try { rmSync(join(runDirFor(botName), 'new'), { force: true }) } catch {}
  }
}

export const newRequestExists = (botName: string) => existsSync(join(runDirFor(botName), 'new'))

export const continueRequestExists = (botName: string) => existsSync(join(runDirFor(botName), 'continue'))

export function removeContinueRequest(botName: string) {
  try { rmSync(join(runDirFor(botName), 'continue'), { recursive: true, force: true }) } catch {}
}

const switchDirFor = (botName: string) => join(runDirFor(botName), 'switch')

const warnedSwitchDirs = new Set<string>()

/**
 * Whether run/<bot>/switch/ can be used: a real directory (lstat, so a link does not
 * count), or absent. Anything else is never read or emptied; that is logged once.
 */
export function switchDirUsable(botName: string): boolean {
  try {
    const info = lstatSync(switchDirFor(botName))
    if (info.isDirectory()) return true
    if (!warnedSwitchDirs.has(botName)) {
      warnedSwitchDirs.add(botName)
      log(`[${botName}] switch is not a directory — ignoring it, so /project requests from a session do nothing`)
    }
    return false
  } catch {
    return true  // absent: nothing to read
  }
}

/**
 * What the requests in run/<bot>/switch/ ask for: the most recently modified file whose
 * name is `default` or a configured project. A name that passes the name rule but is not
 * configured is dropped and reported in `unknown`; any other name is dropped silently.
 * Valid files stay until the request is honoured.
 */
export function pendingSwitch(botName: string, config: BotConfig): { name: string | null; unknown: string[] } {
  const none = { name: null, unknown: [] as string[] }
  if (!switchDirUsable(botName)) return none
  const dir = switchDirFor(botName)
  let names: string[]
  try { names = readdirSync(dir) } catch { return none }
  const { projects } = parseProjects(config.projects)
  let best: { name: string; at: number } | null = null
  const unknown: string[] = []
  for (const name of names) {
    const configured = name === 'default' || (PROJECT_NAME_RE.test(name) && Object.hasOwn(projects, name))
    if (!configured) {
      if (PROJECT_NAME_RE.test(name)) unknown.push(name)
      try { rmSync(join(dir, name), { recursive: true, force: true }) } catch {}
      continue
    }
    const at = mtimeOf(join(dir, name)) ?? 0
    if (!best || at > best.at || (at === best.at && name > best.name)) best = { name, at }
  }
  return { name: best?.name ?? null, unknown }
}

/** Empties the directory: a request is honoured once, also when the switch failed. */
export function clearSwitchRequests(botName: string) {
  if (!switchDirUsable(botName)) return
  const dir = switchDirFor(botName)
  try {
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true })
  } catch {}
}

export const anyRequestExists = (botName: string) => {
  if (newRequestExists(botName) || continueRequestExists(botName)) return true
  if (!switchDirUsable(botName)) return false
  try { return readdirSync(switchDirFor(botName)).length > 0 } catch { return false }
}

/** What honourRequests did; a field is absent when nothing asked for it. */
export interface Honoured {
  unknown?: string[]  // Names asked for that are not configured
  target?: string  // The project a request asked for
  switched?: SwitchResult
  reset?: boolean  // true: the conversation was reset; false: it could not be
  continued?: ContinueResult
  removed?: string  // A project no longer configured, left before continuing
  left?: { name: string; copy: boolean }  // The bot was on a take, and left it first: the take's display name, and whether a copy was used
}

/**
 * Carries out the requests a session left in run/<bot>/: first a switch of
 * project, then a new conversation or another one, which applies to the project
 * switched to. A new conversation wins over another one. All request files are
 * always removed. Synchronous from the first look to the last removal, so that
 * nothing can honour the same request twice.
 * Only for a bot with no live session and no launch in progress.
 * `ended` says what the session was ended for, in case its file is gone.
 */
export function honourRequests(
  botName: string,
  config: BotConfig,
  ended: { forNew?: boolean; forContinue?: boolean } = {},
  claudeDir?: string,
): Honoured {
  const out: Honoured = {}
  const { name: asked, unknown } = pendingSwitch(botName, config)
  if (unknown.length) out.unknown = unknown
  // On a take, what these ask for is about the bot's own conversation: it comes back first.
  const wantsNew = !!ended.forNew || newRequestExists(botName)
  const asking = !!asked || wantsNew || !!ended.forContinue || continueRequestExists(botName)
  const onTake = asking ? readTaken(botName) : null
  const returned = onTake ? returnOnDisk(botName) : null
  if (onTake && returned?.ok) out.left = { name: takenDisplayName(onTake.name), copy: !!returned.copy }
  if (onTake && !returned?.ok) {
    // The take stays: nothing below may touch the pin of a taken conversation.
    clearSwitchRequests(botName)
    rmSync(join(runDirFor(botName), 'new'), { force: true })
    removeContinueRequest(botName)
    if (asked) { out.target = asked; out.switched = { ok: false, reason: 'files', current: readCurrentProject(botName) } }
    if (wantsNew) out.reset = false
    return out
  }
  try {
    if (asked) { out.target = asked; out.switched = switchProject(botName, asked, config) }
  } finally {
    clearSwitchRequests(botName)
  }
  if (ended.forNew || newRequestExists(botName)) {
    out.reset = honourNewRequest(botName)
    removeContinueRequest(botName)
  } else if (ended.forContinue || continueRequestExists(botName)) {
    try {
      // First leave a project that is no longer configured, or its pin would be
      // the one replaced, and the new one then parked as that project's.
      const { removed } = settleProject(botName, config)
      if (removed) out.removed = removed
      out.continued = continueConversation(botName, config, SENTINEL_DIR, claudeDir)
    } finally {
      removeContinueRequest(botName)
    }
  }
  return out
}

/** The message about a /continue: its key in MESSAGES and what it says. */
export function continueNotice(r: ContinueResult): [string, Record<string, string>] {
  if (r.ok) return ['continue_done', { when: agoText(Date.now() - r.lastUsedAt), path: r.folder }]
  return [r.reason === 'none' ? 'continue_none' : 'continue_failed', { path: r.folder }]
}

/** Tells the owner what honourRequests did. One message for a switch that also reset. */
export function announceHonoured(botName: string, state: BotState, honoured: Honoured, io: Pick<MonitorIO, 'notify'>) {
  const { switched, reset, continued, removed, left } = honoured
  if (left) notifyBot(botName, state, 'take_left', io, { urgent: true, vars: { name: left.name, last: left.copy ? renderMessage('take_left_last', {}) : '' } })
  const names = projectNames(parseProjects(state.config.projects).projects).join(', ')
  for (const name of honoured.unknown ?? []) {
    notifyBot(botName, state, 'project_unknown', io, { urgent: true, vars: { name: cleanProjectText(name), names } })
  }
  if (switched?.ok) refreshIdlePresence(botName, state)
  if (switched?.ok) {
    const where = resolveProject(botName, state.config)
    notifyBot(botName, state, 'project_switched', io, {
      urgent: true,
      vars: { project: where.name, path: where.folder, conversation: nextConversationText(botName, state.config) },
    })
  } else if (switched) {
    notifyBot(botName, state, 'project_failed', io, {
      urgent: true,
      vars: { project: honoured.target ?? '', reason: SWITCH_FAILED_REASONS[switched.reason], current: switched.current },
    })
  }
  // The switch notice already says the next message starts a new conversation.
  if (reset !== undefined && !(switched?.ok && reset)) notifyBot(botName, state, reset ? 'new_done' : 'new_failed', io, { urgent: true })
  if (removed) notifyBot(botName, state, 'project_removed', io, { urgent: true, vars: { project: removed } })
  if (continued) {
    const [key, vars] = continueNotice(continued)
    notifyBot(botName, state, key, io, { urgent: true, vars })
  }
}
