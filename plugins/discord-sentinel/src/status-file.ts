// status.json: what the daemon publishes about itself and its bots.

import { type ConversationState, conversationLimit, conversationState } from './claude/conversation.ts'
import { normalizePermissionMode } from './claude/launch.ts'
import { validPlugins, sessionMessages } from './claude/settings.ts'
import { log } from './log.ts'
import { readNotes } from './notes.ts'
import { SENTINEL_DIR, runDirFor, writePrivateFile } from './paths.ts'
import { resolveProject } from './projects.ts'
import type { BotState } from './state.ts'

// ── status.json ────────────────────────────────────────────────────────────────
// What the daemon knows, for `doctor --status` and the commands built on it.
const STATUS_REFRESH_MS = 30_000  // Readers distrust a file older than 120 s
export const STATUS_CHECK_MS = 5000

export interface StatusFile {
  version: string
  pid: number
  started_at: string
  updated_at: string
  bots: Record<string, {
    label: string
    status: BotState['status']
    project: string  // The folder of the current project
    projects: Record<string, string> | null  // The valid configured projects; null when the bot has only its own folder
    current_project: string  // `default` or a configured name
    model: string | null
    effort: string | null
    permission_mode: ReturnType<typeof normalizePermissionMode>
    plugins: string[] | null  // What the bot keeps besides Discord and remember, which are always kept; null for no restriction
    new_conversation_after_hours: number | null
    conversation: ConversationState
    session_messages: 'accept' | 'refuse' | 'default'
    notes: { pending: number; next_due: string | null }
    session: { pid: number; started_at: string; session_id: string | null; ready: boolean } | null
  }>
}

export function buildStatus(i: {
  version: string
  pid: number
  startedAt: number
  now: number
  bots: Map<string, BotState>
  defaultProject: string
  conversationOf?: (botName: string) => ConversationState  // Judged from the bot's run directory, folder and limit by default
}): StatusFile {
  const iso = (ms: number) => new Date(ms).toISOString()
  const entries: StatusFile['bots'] = {}
  for (const [name, state] of i.bots) {
    // Field by field: the config holds the token.
    const { config, sessionPid, sessionStartedAt } = state
    const here = resolveProject(name, config, SENTINEL_DIR, i.defaultProject)
    const { notes } = readNotes(name)
    entries[name] = {
      label: config.label,
      status: state.status,
      project: here.folder,
      projects: Object.keys(here.projects).length ? here.projects : null,
      current_project: here.name,
      model: config.model || null,
      effort: config.effort || null,
      permission_mode: normalizePermissionMode(config.permission_mode),
      plugins: validPlugins(config.plugins),
      new_conversation_after_hours: conversationLimit(config.new_conversation_after_hours),
      session_messages: sessionMessages(config.session_messages) ?? 'default',
      notes: { pending: notes.length, next_due: notes.length ? iso(notes[0].due) : null },
      conversation: i.conversationOf?.(name) ?? conversationState(runDirFor(name), {
        folder: here.folder, hours: config.new_conversation_after_hours, named: here.named,
      }),
      session: state.status === 'active' && sessionPid !== undefined && sessionStartedAt !== undefined
        ? { pid: sessionPid, started_at: iso(sessionStartedAt), session_id: state.sessionId ?? null, ready: state.readyAt !== undefined }
        : null,
    }
  }
  return { version: i.version, pid: i.pid, started_at: iso(i.startedAt), updated_at: iso(i.now), bots: entries }
}

/**
 * Returns a function to call whenever state may have changed: it rewrites the
 * file if anything did, or if the last write is old.
 */
export function createStatusPublisher(
  path: string,
  build: (now: number) => StatusFile,
  clock: () => number = Date.now,
): () => void {
  let lastBody = ''
  let lastAt = -Infinity
  return () => {
    const now = clock()
    try {
      const status = build(now)
      const body = JSON.stringify({ ...status, updated_at: undefined })
      if (body === lastBody && now - lastAt < STATUS_REFRESH_MS) return
      writePrivateFile(path, JSON.stringify(status, null, 2) + '\n')
      lastBody = body
      lastAt = now
    } catch (err: any) {
      log(`Could not write status.json: ${err.message}`)
    }
  }
}

/** Set by the running daemon; they do nothing in an imported module. */
export let publishStatus = () => {}
export function setPublishStatus(value: typeof publishStatus) { publishStatus = value }
export let removeStatus = () => {}
export function setRemoveStatus(value: typeof removeStatus) { removeStatus = value }
