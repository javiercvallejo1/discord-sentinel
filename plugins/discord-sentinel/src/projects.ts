// A bot's projects: which folder it works in, and switching.

import {
  readFileSync,
  existsSync,
  statSync,
  utimesSync,
  copyFileSync,
  chmodSync,
  rmSync,
  renameSync,
  realpathSync,
} from 'fs'
import { isAbsolute, join, resolve } from 'path'
import { log } from './log.ts'
import { SENTINEL_DIR, runDirFor, writePrivateFile, ensurePrivateDir } from './paths.ts'
import { type BotConfig, poolConfig } from './state.ts'
import { readTaken, takenDisplayName } from './taken.ts'

/** A path as the file system sees it: links resolved, or just made absolute when it is not there. */
export function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

function realPath(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/**
 * Whether a conversation that ran in `pinFolder` belongs to `launchFolder`. A pin
 * without a folder does, unless `requireFolder`: a named project has only ever
 * had pins that say where they ran, so one that does not is another project's.
 */
export function sameFolder(pinFolder: string | undefined, launchFolder: string, requireFolder = false): boolean {
  if (!pinFolder) return !requireFolder
  return realPath(pinFolder) === realPath(launchFolder)
}

// ── Projects ───────────────────────────────────────────────────────────────────
/** The rule for a project name, shared with the hook, the approval script and the doctor. */
export const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

/**
 * The valid entries of a bot's `projects`, and one line for each thing ignored.
 * Values are never shown in the lines: they are folders from a config file.
 */
export function parseProjects(value: unknown): { projects: Record<string, string>; problems: string[] } {
  const projects: Record<string, string> = {}
  const problems: string[] = []
  if (value === undefined || value === null) return { projects, problems }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { projects, problems: ['projects: must be an object of names and folders — ignored'] }
  }
  for (const [name, folder] of Object.entries(value as Record<string, unknown>)) {
    if (name === 'default') problems.push('projects: "default" is reserved for the bot\'s own project — ignored')
    else if (!PROJECT_NAME_RE.test(name)) problems.push(`projects: ${JSON.stringify(name)} is not a valid project name — ignored`)
    else if (typeof folder !== 'string' || !isAbsolute(folder)) problems.push(`projects: ${JSON.stringify(name)} must be an absolute folder — ignored`)
    else projects[name] = folder
  }
  return { projects, problems }
}

/**
 * The name in run/<bot>/project: its first line, without surrounding spaces and tabs
 * (the hook and the doctor read it the same way), if it is a name; otherwise `default`.
 * A file bigger than a name could be is not read. Whether the name is configured is
 * resolveProject's business.
 */
export function readCurrentProject(botName: string, sentinelDir = SENTINEL_DIR): string {
  try {
    const file = join(runDirFor(botName, sentinelDir), 'project')
    if (statSync(file).size > 4096) return 'default'
    const first = readFileSync(file, 'utf8').split('\n')[0].replace(/^[ \t]+|[ \t]+$/g, '')
    return PROJECT_NAME_RE.test(first) ? first : 'default'
  } catch {
    return 'default'
  }
}

export interface ResolvedProject {
  name: string  // `default` or a configured name
  folder: string
  named: boolean
  projects: Record<string, string>  // The valid configured entries
  taken?: { name: string }  // The bot is on a copy of a session of the owner's: its cleaned name. `name` is then the fixed word `taken`
}

/** Where the bot works now. A name that is no longer configured resolves to the default project. Silent: callers run often. */
export function resolveProject(botName: string, config: BotConfig, sentinelDir = SENTINEL_DIR, defaultProject = poolConfig.default_project): ResolvedProject {
  const { projects } = parseProjects(config.projects)
  // On a take the folder is the owner's: like a named project, never created and never --continue.
  const taken = readTaken(botName, sentinelDir)
  if (taken) return { name: 'taken', folder: taken.cwd, named: true, projects, taken: { name: takenDisplayName(taken.name) } }
  const name = readCurrentProject(botName, sentinelDir)
  if (name !== 'default' && Object.hasOwn(projects, name)) return { name, folder: projects[name], named: true, projects }
  return { name: 'default', folder: config.project || defaultProject, named: false, projects }
}

export type SwitchResult =
  | { ok: true; from: string; to: string; changed: boolean }
  | { ok: false; reason: 'folder' | 'files' | 'unknown'; current: string }  // `current`: where the bot is now, read back from disk

/**
 * Moves the bot to project `to`, parking the conversation of the one it leaves.
 * Only for a bot with no live session: the caller checks. Every step is a rename
 * or one write, in this order, so a crash leaves nothing changed, the new project
 * with the old project's pin (which is not resumed there: a pin is resumed only in
 * the folder it ran in), or the finished switch. Never a conversation resumed in
 * the wrong folder.
 */
export function switchProject(botName: string, to: string, config: BotConfig, sentinelDir = SENTINEL_DIR): SwitchResult {
  const runDir = runDirFor(botName, sentinelDir)
  const from = readCurrentProject(botName, sentinelDir)
  const { projects } = parseProjects(config.projects)
  const known = to === 'default' || (PROJECT_NAME_RE.test(to) && Object.hasOwn(projects, to))
  if (!known) return { ok: false, reason: 'unknown', current: from }
  if (readTaken(botName, sentinelDir)) return { ok: false, reason: 'files', current: from }  // On a take the bot's own project waits
  if (from === to) return { ok: true, from, to, changed: false }
  // A named project's folder is the owner's: never created. The default one is made at launch.
  if (to !== 'default' && !isDirectory(projects[to])) return { ok: false, reason: 'folder', current: from }

  const pin = join(runDir, 'session.json')
  const previous = join(runDir, 'session.json.previous')
  const rejected = join(runDir, 'session.json.rejected')
  const projectFile = join(runDir, 'project')
  const pins = join(runDir, 'pins')
  const parked = (name: string) => join(pins, `${name}.json`)
  const parkedPrevious = (name: string) => join(pins, `${name}.previous.json`)

  // A switch that fails changes nothing: every step that is done leaves its way back here.
  const snapshot = (path: string) => { try { return { data: readFileSync(path), at: statSync(path).mtime } } catch { return null } }
  type Snapshot = ReturnType<typeof snapshot>
  const restore = (path: string, snap: Snapshot) => {
    if (!snap) { rmSync(path, { force: true }); return }
    writePrivateFile(path, snap.data)
    utimesSync(path, snap.at, snap.at)  // a pin's age is its file's
  }
  const undo: Array<() => void> = []
  try {
    ensurePrivateDir(join(sentinelDir, 'run')); ensurePrivateDir(runDir); ensurePrivateDir(pins)
    const was = {
      pin: snapshot(pin), previous: snapshot(previous), rejected: snapshot(rejected), project: snapshot(projectFile),
      parkedFrom: snapshot(parked(from)), parkedPreviousFrom: snapshot(parkedPrevious(from)),
    }

    // 2. Park what belongs to the project being left.
    undo.push(() => restore(parked(from), was.parkedFrom))
    if (existsSync(pin)) {
      const temp = `${parked(from)}.tmp-${process.pid}`
      try {
        copyFileSync(pin, temp)
        chmodSync(temp, 0o600)
        renameSync(temp, parked(from))
      } catch (err) {
        rmSync(temp, { force: true })
        throw err
      }
    } else {
      rmSync(parked(from), { force: true })  // nothing is saved now: an older parked pin would come back as if it were
    }
    if (existsSync(previous)) {
      renameSync(previous, parkedPrevious(from))
      undo.push(() => { renameSync(parkedPrevious(from), previous); restore(parkedPrevious(from), was.parkedPreviousFrom) })
    } else {
      undo.push(() => restore(parkedPrevious(from), was.parkedPreviousFrom))
      rmSync(parkedPrevious(from), { force: true })
    }
    // A leftover of an earlier failed resume must never be restored into another project.
    undo.push(() => restore(rejected, was.rejected))
    rmSync(rejected, { force: true })

    // 3. Record the new project.
    undo.push(() => restore(projectFile, was.project))
    writePrivateFile(projectFile, `${to}\n`)

    // 4. Install the pin of the project being entered.
    undo.push(() => restore(pin, was.pin))
    if (existsSync(parked(to))) {
      renameSync(parked(to), pin)
      undo.push(() => renameSync(pin, parked(to)))  // runs before the restore above
      if (existsSync(parkedPrevious(to))) {
        renameSync(parkedPrevious(to), previous)
        undo.push(() => renameSync(previous, parkedPrevious(to)))
      }
    } else if (to !== 'default') {
      // Its folder holds conversations of the owner's own: it starts fresh, never --continue.
      writePrivateFile(pin, JSON.stringify({ reset: true, at: new Date().toISOString() }) + '\n')
    } else {
      rmSync(pin, { force: true })
    }
    return { ok: true, from, to, changed: true }
  } catch (err: any) {
    log(`[${botName}] Switching to project ${JSON.stringify(to)} failed: ${err.message}`)
    for (const step of undo.reverse()) {
      try { step() } catch (undoErr: any) { log(`[${botName}] Could not undo a step of the switch: ${undoErr.message}`) }
    }
    // What is on disk now: the old project, unless an undo failed too.
    return { ok: false, reason: 'files', current: readCurrentProject(botName, sentinelDir) }
  }
}

/**
 * The bot's project, after moving a bot whose current one is no longer configured
 * back to the default (its conversation stays parked, in case it is configured again).
 */
export function settleProject(botName: string, config: BotConfig, sentinelDir = SENTINEL_DIR): ResolvedProject & { removed?: string } {
  const name = readCurrentProject(botName, sentinelDir)
  let removed: string | undefined
  // On a take the bot's own project waits, parked: nothing may switch it now.
  if (name !== 'default' && !readTaken(botName, sentinelDir) && !Object.hasOwn(parseProjects(config.projects).projects, name)) {
    const moved = switchProject(botName, 'default', config, sentinelDir)
    log(`[${botName}] Project ${name} is no longer configured — back to the default project${moved.ok ? '' : ` (${moved.reason})`}`)
    if (moved.ok) removed = name
  }
  return { ...resolveProject(botName, config, sentinelDir), ...(removed ? { removed } : {}) }
}

/** The owner's own text, as it may appear in a message or a log: at most 32 characters, letters, digits, - and _ only. */
export function cleanProjectText(text: string): string {
  return text.slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '') || '?'
}

export const projectNames = (projects: Record<string, string>) => ['default', ...Object.keys(projects)]

export const SWITCH_FAILED_REASONS = {
  folder: 'its folder does not exist',
  files: 'its saved conversation files could not be updated',
  unknown: 'it is not a configured project',
} as const
