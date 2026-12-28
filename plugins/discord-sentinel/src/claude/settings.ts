// The settings a bot's Claude Code session starts with: plugins, hooks and session messages.

import { readFileSync } from 'fs'
import { join } from 'path'
import { PLUGINS_DIR, runDirFor } from '../paths.ts'

/** Escape single quotes for safe interpolation inside a single-quoted shell string. */
export const sq = (s: string) => s.replace(/'/g, "'\\''")

export const PERMISSION_MODES = ['auto', 'acceptEdits', 'manual', 'dontAsk', 'plan'] as const

/**
 * Only an unset value (absent or null), "bypass" or "bypassPermissions" skips
 * permission prompts. Anything unrecognised, such as a typo, falls back to "manual".
 */
export function normalizePermissionMode(mode: string | null | undefined): 'bypass' | typeof PERMISSION_MODES[number] {
  if (mode === undefined || mode === null || mode === 'bypass' || mode === 'bypassPermissions') return 'bypass'
  return PERMISSION_MODES.find(m => m === mode) ?? 'manual'
}

export type PermissionToken = ReturnType<typeof normalizePermissionMode>
/** From the strictest to the loosest; `manual` and `dontAsk` are as strict as each other. */
const STRICTNESS: Record<PermissionToken, number> = { plan: 0, manual: 1, dontAsk: 1, acceptEdits: 2, auto: 3, bypass: 4 }
export const PERMISSION_TOKENS = Object.keys(STRICTNESS) as PermissionToken[]

/** The mode a transcript's `permissionMode` names, as this daemon writes it. Anything unknown is `default`, which is `manual`. */
export function permissionFromTranscript(mode: string | undefined): PermissionToken {
  if (mode === 'bypassPermissions') return 'bypass'
  if (mode === 'auto' || mode === 'acceptEdits' || mode === 'dontAsk' || mode === 'plan') return mode
  return 'manual'
}

/** The stricter of two modes; when they are as strict as each other, `own`. */
export function stricterMode(own: PermissionToken, other: PermissionToken): PermissionToken {
  return STRICTNESS[other] < STRICTNESS[own] ? other : own
}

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
  taken?: boolean  // The bot is on a copy of a session of the owner's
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
    // On a copy the bot may run in a stricter mode than its own, in a folder that allows none of this.
    ...(i.taken ? ['reply', 'react', 'edit_message', 'fetch_messages'].map(tool => `mcp__plugin_discord_discord__${tool}`) : []),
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
