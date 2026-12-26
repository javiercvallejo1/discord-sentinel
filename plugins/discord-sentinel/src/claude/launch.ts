// Starting a Claude Code session: the launch line, the wrapper script and the screen session.

import { existsSync, unlinkSync, rmSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import {
  type ResumeMode,
  readSessionPin,
  chooseResume,
  hasResumableSession,
  isResetMarker,
  pinExpired,
  resetConversation,
} from '../claude/conversation.ts'
import {
  sq,
  normalizePermissionMode,
  validPlugins,
  readInstalledPluginIds,
  resolvePlugins,
  buildBotSettings,
} from '../claude/settings.ts'
import {
  NOTE_WAKE_PROMPT,
  WAKE_PROMPT,
  type Wake,
  buildNotesWakeFile,
  buildWakeFile,
} from '../claude/wake-text.ts'
import { readPid, getLockPath } from '../locks.ts'
import { log } from '../log.ts'
import {
  runDirFor,
  ensurePrivateDir,
  RUN_DIR,
  writePrivateFile,
  SENTINEL_DIR,
  LOCKS_DIR,
  CHANNELS_DIR,
} from '../paths.ts'
import { parseProjects, isDirectory, settleProject, sameFolder } from '../projects.ts'
import { switchDirUsable, honourRequests } from '../requests.ts'
import { quitScreen, screenExec, screenNameFor } from '../screen.ts'
import { type BotConfig, isNotesWake, poolConfig } from '../state.ts'
import type { SpawnSpec } from '../winhost.ts'
import { isWindows } from '../winscreen.ts'

export interface LaunchOptions {
  claudeBin: string
  resume: ResumeMode
  model?: string
  effort?: string
  permissionMode?: string | null  // As written in bots.json; normalised here
  settingsPath?: string
  wake?: boolean | 'notes'  // What woke the bot, if anything: a DM (WAKE_PROMPT) or notes
  name?: string  // The session's name, for a new conversation only
}

/**
 * The `exec` line of the spawn wrapper. `--model` and `--effort` are only passed
 * when the bot config sets them; otherwise claude inherits ~/.claude/settings.json.
 * The prompt goes last, after `--`, because `--channels` takes a list.
 */
export function claudeLaunchLine(o: LaunchOptions): string {
  const flags: string[] = []
  if (o.model) flags.push(`--model '${sq(o.model)}'`)
  if (o.effort) flags.push(`--effort '${sq(o.effort)}'`)
  // A new conversation only: the name is stored in the conversation, and one
  // being resumed may be the owner's own.
  if (o.name && o.resume.kind === 'fresh') flags.push(`--name '${sq(o.name)}'`)
  flags.push('--channels plugin:discord@claude-plugins-official')
  const mode = normalizePermissionMode(o.permissionMode)
  flags.push(mode === 'bypass' ? '--dangerously-skip-permissions' : `--permission-mode '${mode}'`)
  if (o.settingsPath) flags.push(`--settings '${sq(o.settingsPath)}'`)
  if (o.resume.kind === 'pinned') flags.push(`--resume '${sq(o.resume.sessionId)}'`)
  if (o.resume.kind === 'continue') flags.push('--continue')
  if (o.wake) flags.push(`-- '${sq(o.wake === 'notes' ? NOTE_WAKE_PROMPT : WAKE_PROMPT)}'`)
  return `exec '${sq(o.claudeBin)}' ${flags.join(' ')}`
}

/** claudeLaunchLine as an argument list, for Windows, where no shell runs it. */
export function claudeLaunchArgs(o: LaunchOptions): string[] {
  const args: string[] = [o.claudeBin]
  if (o.model) args.push('--model', o.model)
  if (o.effort) args.push('--effort', o.effort)
  if (o.name && o.resume.kind === 'fresh') args.push('--name', o.name)
  args.push('--channels', 'plugin:discord@claude-plugins-official')
  const mode = normalizePermissionMode(o.permissionMode)
  if (mode === 'bypass') args.push('--dangerously-skip-permissions')
  else args.push('--permission-mode', mode)
  if (o.settingsPath) args.push('--settings', o.settingsPath)
  if (o.resume.kind === 'pinned') args.push('--resume', o.resume.sessionId)
  if (o.resume.kind === 'continue') args.push('--continue')
  if (o.wake) args.push('--', o.wake === 'notes' ? NOTE_WAKE_PROMPT : WAKE_PROMPT)
  return args
}

// ── Session spawning ───────────────────────────────────────────────────────────
export interface SpawnWrapperOptions {
  botName: string
  config: BotConfig
  project: string
  channelDir: string
  claudeBin: string
  ownerId: string
  lockPath: string
  resume: ResumeMode
  settingsPath?: string
  wake?: boolean | 'notes'
  createProject?: boolean  // Make the folder if it is missing (default). Never for a named project.
}

/**
 * The script screen runs for a session: env vars for personality and approval,
 * the project dir, the lock, then claude.
 */
export function buildSpawnWrapper(o: SpawnWrapperOptions): string {
  const lines = [
    '#!/bin/bash',
    'export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
    // A daemon started from a Claude Code shell would otherwise pass on a child-session marker that turns transcript saving off, breaking resume.
    'unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_CHILD_NOTES_DIR CLAUDE_CODE_SESSION_ID CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_PID',
    `export DISCORD_BOT_TOKEN='${sq(o.config.token)}'`,
    `export DISCORD_BOT_NAME='${sq(o.botName)}'`,
    `export DISCORD_STATE_DIR='${sq(o.channelDir)}'`,
    `export CLAUDE_PROJECT_DIR='${sq(o.project)}'`,
  ]

  // Set approval hook env vars if approval_channel is configured
  if (o.config.approval_channel) {
    lines.push(
      `export DISCORD_APPROVE_BOT_TOKEN='${sq(o.config.token)}'`,
      `export DISCORD_APPROVE_CHANNEL_ID='${sq(o.config.approval_channel)}'`,
      `export DISCORD_APPROVE_USER_ID='${sq(o.ownerId)}'`,
    )
  }

  // Guarantee the project dir exists and that we actually entered it before exec.
  // bots.json can be hand-edited (the docs show a direct jq path that skips
  // add-bot.sh's mkdir) and dirs can be removed after registration. An unguarded
  // `cd` to a missing dir fails silently, leaving claude to launch in the sentinel
  // dir where it blocks on a workspace-trust prompt inside a headless screen.
  //
  // The lock is the wrapper's own PID, which `exec` hands to claude. It is written
  // to a temp name and renamed so the lock monitor never reads a half-written file.
  const lock = sq(o.lockPath)
  lines.push(
    ...(o.createProject === false ? [] : [`mkdir -p '${sq(o.project)}'`]),
    `cd '${sq(o.project)}' || { echo '[sentinel] project dir unavailable, aborting' >&2; exit 1; }`,
    // The umask stays in the subshell, so claude's own files do not get it.
    `( umask 077; echo $$ > '${lock}.tmp' ) && mv '${lock}.tmp' '${lock}'`,
    claudeLaunchLine({
      claudeBin: o.claudeBin,
      resume: o.resume,
      model: o.config.model,
      effort: o.config.effort,
      permissionMode: o.config.permission_mode,
      settingsPath: o.settingsPath,
      wake: o.wake,
      name: `bot-${o.botName}`,
    }),
  )
  return lines.join('\n') + '\n'
}

// The environment the wrapper unsets: see buildSpawnWrapper.
const INHERITED_SESSION_VARS = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID']

/**
 * buildSpawnWrapper for Windows: the same launch as data, which winhost.ts runs.
 * The host writes the lock with claude's pid once it has started it.
 */
export function buildSpawnSpec(o: SpawnWrapperOptions): SpawnSpec {
  const env: Record<string, string> = {
    DISCORD_BOT_TOKEN: o.config.token,
    DISCORD_BOT_NAME: o.botName,
    DISCORD_STATE_DIR: o.channelDir,
    CLAUDE_PROJECT_DIR: o.project,
  }
  if (o.config.approval_channel) {
    env.DISCORD_APPROVE_BOT_TOKEN = o.config.token
    env.DISCORD_APPROVE_CHANNEL_ID = o.config.approval_channel
    env.DISCORD_APPROVE_USER_ID = o.ownerId
  }
  return {
    argv: claudeLaunchArgs({
      claudeBin: o.claudeBin,
      resume: o.resume,
      model: o.config.model,
      effort: o.config.effort,
      permissionMode: o.config.permission_mode,
      settingsPath: o.settingsPath,
      wake: o.wake,
      name: `bot-${o.botName}`,
    }),
    cwd: o.project,
    createCwd: o.createProject !== false,
    env,
    unset: INHERITED_SESSION_VARS,
    lock: o.lockPath,
  }
}

/**
 * Start the wrapper in a detached screen and wait for the lock it writes.
 * Returns the PID of the running session, or null when none came up.
 */
export async function launchInScreen(
  screenName: string,
  wrapperScript: string,
  lockPath: string,
  attempts = 15,
): Promise<number | null> {
  quitScreen(screenName)  // An orphan with the same name would shadow the new session
  try { unlinkSync(lockPath) } catch {}

  screenExec(['-dmS', screenName, wrapperScript], { timeout: 10000, stdio: 'ignore' })

  for (let i = 0; i < attempts; i++) {
    await new Promise(r => setTimeout(r, 500))
    const pid = readPid(lockPath)
    if (pid === null) continue
    try {
      process.kill(pid, 0)
      return pid
    } catch (err: any) {
      if (err.code === 'EPERM') return pid
    }
  }

  quitScreen(screenName)
  try { unlinkSync(lockPath) } catch {}
  return null
}

/** SENTINEL_CLAUDE_BIN if set, else the first common install location, else PATH. */
export function resolveClaudeBin(): string {
  if (process.env.SENTINEL_CLAUDE_BIN) return process.env.SENTINEL_CLAUDE_BIN
  if (isWindows) return Bun.which('claude') ?? join(homedir(), '.local', 'bin', 'claude.exe')
  const claudePaths = [
    join(homedir(), '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ]
  return claudePaths.find(p => existsSync(p)) ?? 'claude'
}

/**
 * Set up run/<bot>/ for a new session: drop what the last one left and write the
 * settings file. session.json, the pin, stays.
 */
function prepareRunDir(botName: string, config: BotConfig, installedPluginsPath?: string) {
  const runDir = runDirFor(botName)
  ensurePrivateDir(RUN_DIR)
  ensurePrivateDir(runDir)

  // wake.txt goes too, so an old message is never replayed.
  for (const name of ['sleep', 'failure.json', 'stopped-at', 'turn-ended', 'ready', 'wake.txt', 'command.json', 'prompted', 'note.txt', 'note.taken', 'goal.json', 'goal.taken']) {
    rmSync(join(runDir, name), { recursive: true, force: true })
  }

  const settingsPath = join(runDir, 'settings.json')
  const plugins = validPlugins(config.plugins)
  if (!plugins && config.plugins !== undefined && config.plugins !== null) {
    log(`[${botName}] plugins: must be a list of names — not limiting plugins`)
  }
  const installedPlugins = plugins ? readInstalledPluginIds(installedPluginsPath) : null
  if (plugins && !installedPlugins) log(`[${botName}] plugins: installed_plugins.json cannot be read — not limiting plugins`)
  if (plugins && installedPlugins) {
    for (const entry of resolvePlugins(plugins, installedPlugins).unmatched) log(`[${botName}] plugins: ${JSON.stringify(entry)} is not installed`)
  }
  // The names the hook and the approval script know: default, then what is configured.
  const { projects, problems } = parseProjects(config.projects)
  for (const problem of problems) log(`[${botName}] ${problem}`)
  // A project whose folder is missing is not offered: the model would promise a switch that cannot happen.
  const configured: string[] = []
  for (const [name, folder] of Object.entries(projects)) {
    if (isDirectory(folder)) configured.push(name)
    else log(`[${botName}] project ${name}: its folder does not exist — not offered to the session`)
  }
  const listed = ['default', ...configured]
  writePrivateFile(join(runDir, 'projects.txt'), listed.join('\n') + '\n')
  if (switchDirUsable(botName)) ensurePrivateDir(join(runDir, 'switch'))
  const settings = buildBotSettings({
    sentinelDir: SENTINEL_DIR, botName, approval: !!config.approval_channel, plugins, installedPlugins,
    projectNames: configured.length ? listed : [],  // The hook prints a switch command for each name only when the bot has projects
    sessionMessages: config.session_messages,
  })
  writePrivateFile(settingsPath, JSON.stringify(settings, null, 2) + '\n')
  return { runDir, settingsPath }
}

/**
 * Start a session for a bot, handing it the DM or the notes that woke it. Resumes the bot's
 * pinned conversation when it can, and starts fresh if that launch does not come
 * up. Returns the session's PID and how it was launched, or null when none is
 * running.
 */
export async function spawnSession(
  botName: string,
  config: BotConfig,
  wake?: Wake,
  // Where to read the installed plugins and the saved conversations from (tests)
  options: { installedPluginsPath?: string; claudeDir?: string } = {},
): Promise<{ pid: number; resume: ResumeMode['kind'] } | null> {
  const permissionMode = normalizePermissionMode(config.permission_mode)
  if (permissionMode === 'manual' && config.permission_mode !== 'manual') {
    log(`[${botName}] Unrecognised permission_mode ${JSON.stringify(config.permission_mode)} — using "manual"`)
  }

  try {
    // Requests a session left behind come first, whatever the files say: a switch
    // decides the launch folder and a reset decides the conversation. If a reset
    // cannot be done the launch is still fresh: the owner asked.
    const honoured = honourRequests(botName, config, {}, options.claudeDir)
    const newFailed = honoured.reset === false
    const current = settleProject(botName, config)
    const project = current.folder
    // A named project's folder holds the owner's own work: it is never created.
    if (current.named && !isDirectory(project)) {
      log(`[${botName}] Not launching in project ${current.name}: its folder does not exist`)
      return null
    }

    const { runDir, settingsPath } = prepareRunDir(botName, config, options.installedPluginsPath)

    const launch = async (resume: ResumeMode): Promise<number | null> => {
      const how = resume.kind === 'pinned' ? `pinned ${resume.sessionId.slice(0, 8)}`
        : resume.kind === 'continue' ? '--continue (no pin yet)'
        : resume.why === 'reset' ? 'fresh (new conversation requested)'
        : resume.why === 'folder' ? 'fresh (saved conversation belongs to another folder)'
        : resume.why === 'expired' ? `fresh (conversation older than ${config.new_conversation_after_hours} h)`
        : 'fresh'
      log(`[${botName}] Launch: ${how}${config.model ? ` · model ${config.model}` : ''}${config.effort ? ` · effort ${config.effort}` : ''} · permission ${permissionMode}${current.named ? ` · project ${current.name}` : ''}`)

      const wrapperScript = join(LOCKS_DIR, `spawn-${botName}.${isWindows ? 'json' : 'sh'}`)
      // Written for every launch: the hook of a failed one may have consumed it.
      if (wake) writePrivateFile(join(runDir, 'wake.txt'), isNotesWake(wake) ? buildNotesWakeFile(wake) : buildWakeFile(wake))
      ensurePrivateDir(LOCKS_DIR)
      const spawnOptions: SpawnWrapperOptions = {
        botName,
        config,
        project,
        channelDir: join(CHANNELS_DIR, `discord-${botName}`),
        claudeBin: resolveClaudeBin(),
        ownerId: poolConfig.owner_id,
        lockPath: getLockPath(botName),
        resume,
        settingsPath,
        wake: wake && isNotesWake(wake) ? 'notes' : !!wake,
        createProject: !current.named,
      }
      writePrivateFile(wrapperScript, isWindows
        ? JSON.stringify(buildSpawnSpec(spawnOptions), null, 2) + '\n'
        : buildSpawnWrapper(spawnOptions), 0o700)
      return launchInScreen(screenNameFor(botName), wrapperScript, getLockPath(botName))
    }

    // See "Session resume detection" above for why --continue is conditional.
    const pin = readSessionPin(runDir)
    const resume = newFailed ? { kind: 'fresh', why: 'reset' } as ResumeMode : chooseResume({
      pinFileExists: existsSync(join(runDir, 'session.json')),
      pin,
      transcriptExists: !!pin && existsSync(pin.transcriptPath),
      projectHasSessions: hasResumableSession(project),
      reset: isResetMarker(runDir),
      sameFolder: sameFolder(pin?.cwd, project, current.named),
      expired: !!pin && pinExpired(pin, config.new_conversation_after_hours),
      namedProject: current.named,
    })
    // The pin itself is not resumable now. Moving it aside is what makes the
    // next launch fresh too, if this one dies before its session starts.
    if (resume.kind === 'fresh' && resume.why === 'expired') {
      try {
        resetConversation(botName)
      } catch (err: any) {
        log(`[${botName}] Could not set the expired conversation aside: ${err.message}`)
      }
    }

    let launched = resume
    let pid = await launch(launched)
    if (!pid && resume.kind === 'pinned') {
      // Never --continue here: it would pick up some other conversation.
      log(`[${botName}] Pinned conversation did not come up — starting a fresh one`)
      launched = { kind: 'fresh' }
      pid = await launch(launched)
    }

    log(pid
      ? `[${botName}] Session running in screen '${screenNameFor(botName)}' (PID ${pid})`
      : `[${botName}] No live session after spawn — it exited or never started`)
    return pid ? { pid, resume: launched.kind } : null
  } catch (err: any) {
    log(`[${botName}] Spawn failed: ${err.message}`)
    return null
  }
}
