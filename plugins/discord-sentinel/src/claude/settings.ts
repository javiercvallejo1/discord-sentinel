// The settings a bot's Claude Code session starts with: plugins, hooks and session messages.

import { readFileSync, join } from '../external.ts'
import { PLUGINS_DIR, runDirFor } from '../paths.ts'

// ── Session resume detection ───────────────────────────────────────────────────
// Claude Code keeps per-project conversation logs at
//   ~/.claude/projects/<slug>/<session-id>.jsonl
// where <slug> is the project path with every non-alphanumeric character
// replaced by '-' (e.g. /a/b_c.d -> -a-b-c-d), not just slashes. Mirror that
// exactly or paths containing '_', '.' or spaces never match their real session
// dir and --continue is silently skipped on every relaunch. Trailing slashes are
// stripped because Claude resolves cwd without them before encoding.
//
// `claude --continue` needs one of those .jsonl files to exist. It is missing on
// a fresh project, and it goes missing again on a long-idle one: Claude sweeps
// session logs after `cleanupPeriodDays` (30 by default), so a bot that sat
// quiet for a month comes back to an empty dir. Either way claude exits within
// seconds ("No conversation found to continue"), the sentinel sees a dead PID
// and falls back to idle, and the bot looks like it is silently ignoring DMs.
// Only ask for --continue when there is actually something to continue.

/** Escape single quotes for safe interpolation inside a single-quoted shell string. */
export const sq = (s: string) => s.replace(/'/g, "'\\''")

/** The turn failures a session reports through its StopFailure hook. */
export const FAILURE_TYPES = [
  'rate_limit', 'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error',
  'invalid_request', 'model_not_found', 'server_error', 'max_output_tokens', 'cloud_credential_error', 'unknown',
] as const

/** A bot's `plugins`: the list, only if every entry is text. Anything else limits nothing. */
export function validPlugins(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string') ? value : null
}

/** A bot's `session_messages` when it is one of the two values; null otherwise. */
export function sessionMessages(value: unknown): 'accept' | 'refuse' | null {
  return value === 'accept' || value === 'refuse' ? value : null
}

/** The line to log about a `session_messages` that is set to something else. */
export function sessionMessagesProblem(botName: string, value: unknown): string | null {
  if (value === undefined || value === null || sessionMessages(value)) return null
  return `[${botName}] session_messages must be "accept" or "refuse" — ignored`
}

/**
 * The plugins a bot session always keeps, by exact id: the one that carries the Discord
 * channel, and `remember`, which lets a bot keep what matters between conversations.
 * A `plugins` list cannot drop them. (The --channels flag names the Discord id on its
 * own; that is a separate use.)
 */
export const ALWAYS_KEPT_PLUGIN_IDS: readonly string[] = ['discord@claude-plugins-official', 'remember@claude-plugins-official']

/**
 * The ids in Claude Code's installed_plugins.json, sorted; null when the file is
 * missing or is not what it should be.
 */
export function readInstalledPluginIds(path = join(PLUGINS_DIR, 'installed_plugins.json')): string[] | null {
  try {
    const plugins = JSON.parse(readFileSync(path, 'utf8'))?.plugins
    if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) return null
    return Object.keys(plugins).sort()
  } catch {
    return null
  }
}

/**
 * What a bot's plugin list means for the installed plugins: the ids to disable,
 * and the entries that match nothing. An entry is a full id, or a bare name that
 * matches that plugin in every marketplace.
 */
export function resolvePlugins(plugins: unknown[], installed: string[]): { disabled: string[]; unmatched: string[] } {
  const entries = plugins.filter((entry): entry is string => typeof entry === 'string')
  const matches = (entry: string, id: string) => entry.includes('@') ? entry === id : entry === id.split('@')[0]
  return {
    disabled: installed.filter(id => !ALWAYS_KEPT_PLUGIN_IDS.includes(id) && !entries.some(entry => matches(entry, id))),
    unmatched: entries.filter(entry => !installed.some(id => matches(entry, id))),
  }
}

/** The settings file a bot session is started with (`claude --settings`). */
export function buildBotSettings(i: {
  sentinelDir: string
  botName: string
  approval: boolean
  plugins?: string[] | null  // The bot's own list; null or undefined for no restriction
  installedPlugins?: string[] | null  // What is installed; null when that is not known
  projectNames?: string[]  // The names a switch can be requested for (projects.txt); none when the bot has no projects
  sessionMessages?: unknown  // The bot's `session_messages`, as written in bots.json
}): {
  permissions: { allow: string[] }
  hooks: Record<string, unknown[]>
  enabledPlugins?: Record<string, false>
  crossSessionInbound?: 'accept' | 'refuse'
} {
  const script = (name: string) => `'${sq(join(i.sentinelDir, name))}'`
  const run = (command: string) => [{ type: 'command', command }]
  const botHook = (event: string, type?: string) =>
    run(`${script('bot-hook.sh')} ${event} '${sq(i.botName)}'${type ? ` ${type}` : ''}`)

  const hooks: Record<string, unknown[]> = {
    SessionStart: [{ matcher: '', hooks: botHook('session-start') }],
    Stop: [{ hooks: botHook('stop') }],
    StopFailure: FAILURE_TYPES.map(type => ({ matcher: type, hooks: botHook('stop-failure', type) })),
    // Runs for every message the channel delivers; the script bounds its own lookup well within this.
    UserPromptSubmit: [{ hooks: [{ ...botHook('prompt')[0], timeout: 15 }] }],
  }
  if (i.approval) {
    // A hook that Claude Code cancels does not block the tool, so the timeout is
    // explicit: the script answers well within it.
    hooks.PreToolUse = [{
      matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: script('discord-approve.sh'), timeout: 300 }],
    }]
  }

  // Byte for byte the commands bot-hook.sh tells the model to run for /sleep,
  // /new and /continue, so a bot that asks for permissions does not ask for these.
  const runDir = runDirFor(i.botName, i.sentinelDir)
  const allow = [
    ...['sleep', 'new', 'continue'].map(name => `Bash(touch '${sq(join(runDir, name))}')`),
    ...(i.projectNames ?? []).map(name => `Bash(touch '${sq(join(runDir, 'switch', name))}')`),
    // Its own notes: bot-hook.sh tells the model a command that starts just so.
    `Bash(${script('note')} '${sq(i.botName)}' *)`,
  ]
  const inbound = sessionMessages(i.sessionMessages)
  const settings = { permissions: { allow }, hooks, ...(inbound ? { crossSessionInbound: inbound } : {}) }

  // Only ever false: the file may switch a plugin off for this session, and
  // never on, which would override the owner's own choice elsewhere.
  if (i.plugins && i.installedPlugins) {
    const { disabled } = resolvePlugins(i.plugins, i.installedPlugins)
    return { ...settings, enabledPlugins: Object.fromEntries(disabled.map(id => [id, false as const])) }
  }
  return settings
}
