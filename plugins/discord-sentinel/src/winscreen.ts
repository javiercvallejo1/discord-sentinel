// `screen` for Windows, where there is none. Each session runs in a host process
// (winhost.ts) in a console window of its own; the daemon talks to it through files
// in screens/<id>/, so nothing here starts a process per keystroke.
//
// The functions answer as `screen` does: `-ls` prints the same listing, and a
// session is addressed by its <pid>.<name> id, the pid being the host's. What reads
// that output (screen.ts, typing.ts, the scripts) needs no change.

import { spawn, execFileSync } from 'child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { join } from 'path'

export const isWindows = process.platform === 'win32'

/** A local keystroke this recent makes the session read as attached: nothing is typed into it. */
export const ATTACHED_MS = 60_000

export const screensDirFor = (sentinelDir: string) => join(sentinelDir, 'locks', 'screens')

let seq = 0
const uniqueName = () => `${Date.now().toString().padStart(15, '0')}-${process.pid}-${String(seq++).padStart(6, '0')}`

// Windows gives a dead process's id to a new one, and a pid file outlives a restart
// of the computer. So a host, the service and the daemon each hold a named pipe with
// their pid in its name, which Windows removes when they end, however they end.
const PIPES = '\\\\.\\pipe\\'
const pipeName = (pid: number) => `discord-sentinel-${pid}`

/** Hold this process's pipe. Await it before writing the pid where others read it. */
export function markAlive(): Promise<void> {
  if (!isWindows) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy())
    server.once('error', reject)
    server.listen(PIPES + pipeName(process.pid), () => {
      server.unref()
      resolve()
    })
  })
}

/** Whether `pid` is a running process of the sentinel, not another one with its number. */
export function alive(pid: number): boolean {
  if (isWindows) {
    // Listed, not opened: opening a pipe connects to it.
    try { return readdirSync(PIPES).includes(pipeName(pid)) } catch { return false }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err.code === 'EPERM'
  }
}

/** The ids of the sessions whose host is running. A dead host's folder is removed. */
export function sessionIds(screensDir: string): { id: string; attached: boolean }[] {
  let names: string[]
  try {
    names = readdirSync(screensDir)
  } catch {
    return []
  }
  const out: { id: string; attached: boolean }[] = []
  for (const id of names) {
    const m = id.match(/^(\d+)\.(\S+)$/)
    if (!m) continue
    if (!alive(Number(m[1]))) {
      rmSync(join(screensDir, id), { recursive: true, force: true })
      continue
    }
    let attached = false
    try { attached = Date.now() - statSync(join(screensDir, id, 'attached')).mtimeMs < ATTACHED_MS } catch {}
    out.push({ id, attached })
  }
  return out
}

/** The text `screen -ls` prints, for the same parsers. */
export function listing(screensDir: string): string {
  const ids = sessionIds(screensDir)
  if (!ids.length) return `No Sockets found in ${screensDir}.\n`
  const rows = ids.map(s => `\t${s.id}\t(${s.attached ? 'Attached' : 'Detached'})`)
  return `There ${ids.length === 1 ? 'is a screen' : 'are screens'} on:\n${rows.join('\n')}\n${ids.length} Socket${ids.length === 1 ? '' : 's'} in ${screensDir}.\n`
}

function sessionDir(screensDir: string, id: string): string {
  const dir = join(screensDir, id)
  if (!existsSync(join(dir, 'in'))) throw Object.assign(new Error(`No screen session found: ${id}`), { status: 1 })
  return dir
}

function writeAtomic(path: string, text: string) {
  const temp = `${path}.tmp`
  writeFileSync(temp, text)
  renameSync(temp, path)
}

/** `-X stuff`: the text, typed as is. Throws when there is no such session. */
export function stuff(screensDir: string, id: string, text: string) {
  writeAtomic(join(sessionDir(screensDir, id), 'in', `${uniqueName()}.txt`), text)
}

/** `-X hardcopy`: the host writes the visible screen into `file`. Throws when there is no such session. */
export function hardcopy(screensDir: string, id: string, file: string) {
  writeAtomic(join(sessionDir(screensDir, id), 'in', `${uniqueName()}.hardcopy`), file)
}

/** `-X quit`: end the host and everything it started. */
export function quit(screensDir: string, id: string) {
  const pid = Number(id.split('.')[0])
  if (pid > 0 && alive(pid)) {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, stdio: 'ignore' }) } catch {}
  }
  rmSync(join(screensDir, id), { recursive: true, force: true })
}

/** The bun that runs a host: it needs a terminal (Bun 1.5 or later on Windows). */
export const hostBun = () => process.env.SENTINEL_HOST_BUN || process.execPath

/**
 * `-dmS <name> <spec>`: start a host in a console window of its own, running the
 * launch described by the spec file (see buildSpawnSpec). It outlives the daemon.
 */
export function launch(screensDir: string, name: string, specPath: string, hostScript: string) {
  mkdirSync(screensDir, { recursive: true })
  const child = spawn(hostBun(), [hostScript, 'host', screensDir, name, specPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: process.env.SENTINEL_HOST_HIDDEN === '1',  // Tests: no window
  })
  child.unref()
}

/** Run a `screen` command line the way `screen` would, returning what it prints. */
export function runScreen(screensDir: string, hostScript: string, args: string[]): string {
  const at = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined }
  if (args[0] === '-ls' || args[0] === '-list') return listing(screensDir)
  if (args[0] === '--version' || args[0] === '-v') return 'Screen version 4.00.03 (discord-sentinel for Windows)\n'
  const detachedName = at('-dmS')
  if (detachedName) {
    launch(screensDir, detachedName, args[args.indexOf('-dmS') + 2]!, hostScript)
    return ''
  }
  const id = at('-S')
  const command = at('-X')
  if (id && command) {
    const full = resolveId(screensDir, id)
    const rest = args.slice(args.indexOf('-X') + 2)
    if (command === 'quit') quit(screensDir, full)
    else if (command === 'stuff') stuff(screensDir, full, rest[0] ?? '')
    else if (command === 'hardcopy') hardcopy(screensDir, full, rest.filter(a => a !== '-h')[0]!)
    else throw Object.assign(new Error(`unsupported screen command: ${command}`), { status: 1 })
    return ''
  }
  if (args[0] === '-r' || args[0] === '-x') {
    return 'On Windows each session runs in its own window: look there.\n'
  }
  throw Object.assign(new Error(`unsupported screen arguments: ${args.join(' ')}`), { status: 1 })
}

/** A full <pid>.<name> id as given, or the one session with that name. */
function resolveId(screensDir: string, id: string): string {
  if (/^\d+\./.test(id)) return id
  const found = sessionIds(screensDir).filter(s => s.id.slice(s.id.indexOf('.') + 1) === id)
  if (found.length !== 1) throw Object.assign(new Error(`No screen session found: ${id}`), { status: 1 })
  return found[0]!.id
}
