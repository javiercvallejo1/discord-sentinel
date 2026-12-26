// The Windows session host, and the `screen` command for the scripts.
//
//   bun winhost.ts host <screensDir> <name> <spec.json>   run one session (started by winscreen.launch)
//   bun winhost.ts screen <screen arguments>              what `screen` does, for bash scripts
//
// A host runs the claude of a spec in a pseudo console, shows it in its own window
// (the owner can watch and type), and serves screens/<id>/in: text files are
// typed, hardcopy files ask for the visible screen. Its pid is the session's: the
// lock holds claude's own pid, as the wrapper's `exec` gives it on Linux.

import { Terminal } from '@xterm/headless'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { resolveSentinelDir } from './paths.ts'
import { alive, markAlive, runScreen, screensDirFor } from './winscreen.ts'

export interface SpawnSpec {
  argv: string[]
  cwd: string
  createCwd: boolean
  env: Record<string, string>
  unset: string[]
  lock: string
}

const POLL_MS = 50

export function screenText(term: Terminal): string {
  const b = term.buffer.active
  const lines: string[] = []
  for (let i = 0; i < term.rows; i++) lines.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? '')
  return lines.join('\n') + '\n'
}

async function host(screensDir: string, name: string, specPath: string): Promise<number> {
  const id = `${process.pid}.${name}`
  const dir = join(screensDir, id)
  const inbox = join(dir, 'in')
  await markAlive()  // First: a folder without a live host is removed
  mkdirSync(inbox, { recursive: true })
  process.stdout.write(`\x1b]0;${name}\x07`)

  const fail = async (message: string) => {
    process.stdout.write(`[sentinel] ${message}\r\n`)
    rmSync(dir, { recursive: true, force: true })
    await Bun.sleep(5000)  // Long enough to read before the window closes
    return 1
  }

  let spec: SpawnSpec
  try {
    spec = JSON.parse(readFileSync(specPath, 'utf8'))
  } catch (err: any) {
    return fail(`cannot read the launch spec: ${err.message}`)
  }
  if (spec.createCwd) mkdirSync(spec.cwd, { recursive: true })
  if (!existsSync(spec.cwd)) return fail('project dir unavailable, aborting')

  const env: Record<string, string | undefined> = { ...process.env, ...spec.env }
  for (const key of spec.unset) delete env[key]

  const cols = process.stdout.columns || 120
  const rows = process.stdout.rows || 40
  const term = new Terminal({ cols, rows, allowProposedApi: true })
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(spec.argv, {
      cwd: spec.cwd,
      env,
      terminal: {
        cols, rows,
        data(_t: unknown, data: Uint8Array) { term.write(data); process.stdout.write(data) },
      },
    } as any)
  } catch (err: any) {
    return fail(`cannot start ${spec.argv[0]}: ${err.message}`)
  }
  const pty = (proc as any).terminal

  // The lock, as the wrapper writes it: a temp name, then renamed.
  writeFileSync(`${spec.lock}.tmp`, `${proc.pid}\n`, { mode: 0o600 })
  renameSync(`${spec.lock}.tmp`, spec.lock)

  // The owner's keys. Each marks the session attached for a while.
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  process.stdin.on('data', data => {
    try { pty.write(data) } catch {}
    try { writeFileSync(join(dir, 'attached'), '') } catch {}
  })
  process.stdout.on('resize', () => {
    const c = process.stdout.columns, r = process.stdout.rows
    try { pty.resize(c, r); term.resize(c, r) } catch {}
  })

  let done = false
  proc.exited.then(() => { done = true })
  while (!done) {
    let names: string[] = []
    try { names = readdirSync(inbox).filter(n => !n.endsWith('.tmp')).sort() } catch {}
    for (const file of names) {
      const path = join(inbox, file)
      let body: string
      try { body = readFileSync(path, 'utf8') } catch { continue }
      rmSync(path, { force: true })
      if (file.endsWith('.txt')) {
        try { pty.write(body) } catch {}
      } else if (file.endsWith('.hardcopy')) {
        try { writeFileSync(body, screenText(term)) } catch {}
      }
    }
    await Bun.sleep(POLL_MS)
  }
  rmSync(dir, { recursive: true, force: true })
  return proc.exitCode ?? 0
}

// ── The service ──────────────────────────────────────────────────────────────
// What systemd's Restart=always and KillMode=process do on Linux: keep one daemon
// running, restart it 5 s after it exits, and never end the bot sessions with it.
// Started at logon by the Startup folder entry install-daemon.sh writes.

const RESTART_MS = 5000

function readPidFile(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, 'utf8').trim())
    return pid > 0 && alive(pid) ? pid : null
  } catch {
    return null
  }
}

async function service(sentinelDir: string): Promise<number> {
  const locks = join(sentinelDir, 'locks')
  const logs = join(sentinelDir, 'logs')
  mkdirSync(locks, { recursive: true })
  mkdirSync(logs, { recursive: true })
  const servicePid = join(locks, 'service.pid')
  const daemonPid = join(locks, 'daemon.pid')
  if (readPidFile(servicePid)) return 0  // Already running
  await markAlive()
  writeFileSync(servicePid, `${process.pid}\n`)
  const { openSync } = await import('fs')
  for (;;) {
    const out = openSync(join(logs, 'sentinel-stdout.log'), 'a')
    const err = openSync(join(logs, 'sentinel-stderr.log'), 'a')
    const child = Bun.spawn([process.execPath, join(sentinelDir, 'sentinel.ts')], {
      cwd: sentinelDir, stdio: ['ignore', out, err], windowsHide: true,
    } as any)
    writeFileSync(daemonPid, `${child.pid}\n`)
    await child.exited
    await Bun.sleep(RESTART_MS)
  }
}

/** Stop the service and the daemon, each alone: the bot sessions keep running, as on Linux. */
function stopService(sentinelDir: string) {
  const { execFileSync } = require('child_process') as typeof import('child_process')
  for (const name of ['service.pid', 'daemon.pid']) {
    const path = join(sentinelDir, 'locks', name)
    const pid = readPidFile(path)
    if (pid) try { execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' }) } catch {}
    rmSync(path, { force: true })
  }
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2)
  if (mode === 'service') {
    process.exit(await service(resolveSentinelDir(process.env.SENTINEL_DIR)))
  } else if (mode === 'service-stop') {
    stopService(resolveSentinelDir(process.env.SENTINEL_DIR))
    process.exit(0)
  } else if (mode === 'service-status') {
    const dir = resolveSentinelDir(process.env.SENTINEL_DIR)
    const s = readPidFile(join(dir, 'locks', 'service.pid'))
    const d = readPidFile(join(dir, 'locks', 'daemon.pid'))
    process.stdout.write(`service ${s ?? 'stopped'} daemon ${d ?? 'stopped'}\n`)
    process.exit(s && d ? 0 : 1)
  } else if (mode === 'host') {
    const [screensDir, name, specPath] = rest
    process.exit(await host(screensDir!, name!, specPath!))
  } else if (mode === 'screen') {
    const screensDir = screensDirFor(resolveSentinelDir(process.env.SENTINEL_DIR))
    try {
      process.stdout.write(runScreen(screensDir, import.meta.path, rest))
      // `screen -ls` exits 1 on Linux when it lists; the scripts expect nothing else of it.
      process.exit(0)
    } catch (err: any) {
      process.stderr.write(`${err.message}\n`)
      process.exit(err.status ?? 1)
    }
  } else {
    process.stderr.write('usage: winhost.ts host <screensDir> <name> <spec> | screen <args>\n')
    process.exit(2)
  }
}
