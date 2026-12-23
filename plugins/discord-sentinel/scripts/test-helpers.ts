// Shared by the script tests (the *.test.ts files beside this one).
import { beforeEach, afterEach, afterAll } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const BOT = 'test-agent'
export const SESSION_ID = '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9'

// `outer` holds only `dir`, so a test can prove nothing escaped $SENTINEL_DIR.
export let outer: string
export let dir: string

/** Copy bot-hook.sh into `target`, which then plays the role of $SENTINEL_DIR. */
export function deployHook(target: string) {
  mkdirSync(target, { recursive: true })
  copyFileSync(join(import.meta.dir, 'bot-hook.sh'), join(target, 'bot-hook.sh'))
  chmodSync(join(target, 'bot-hook.sh'), 0o755)
}

// macOS checks every newly created executable the first time it runs, which takes many times as
// long as the run, and under load the checks queue up. So the tests run a copied script as
// `/bin/bash <script>`, and a stand-in tool is written once and hard-linked into place.
const standIns = new Map<string, string>()
let standInDir: string | undefined

/**
 * Put an executable with this content at `path`, replacing what is there. The file is shared:
 * to change it, call this again; never write to `path`. Content that must differ between tests
 * finds its files from "${0%/*}", its own folder, so that it stays the same text.
 */
export function standIn(path: string, content: string) {
  let original = standIns.get(content)
  if (!original) {
    standInDir ??= mkdtempSync(join(tmpdir(), 'sentinel-stand-in-'))
    original = join(standInDir, String(standIns.size))
    writeFileSync(original, content)
    chmodSync(original, 0o755)
    standIns.set(content, original)
  }
  rmSync(path, { force: true })
  linkSync(original, path)
}

export function runHook(args: string[], stdin: unknown, opts: { sentinelDir?: string; path?: string; env?: Record<string, string> } = {}) {
  const sentinelDir = opts.sentinelDir ?? dir
  const input = typeof stdin === 'string' ? stdin : JSON.stringify(stdin)
  const r = Bun.spawnSync(['/bin/bash', join(sentinelDir, 'bot-hook.sh'), ...args], {
    stdin: Buffer.from(input),
    // HOME points inside the temp tree: the hook must never need the real one.
    env: { PATH: opts.path ?? process.env.PATH ?? '', HOME: sentinelDir, ...opts.env },
    cwd: sentinelDir,
  })
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

/** A PATH holding the basic tools the hook uses, but no jq. */
export function pathWithoutJq(): string {
  const bin = join(outer, 'bin')
  mkdirSync(bin)
  for (const tool of ['cat', 'date', 'mkdir', 'mv', 'touch', 'rm', 'dirname', 'mktemp', 'sed', 'wc', 'tr']) {
    const real = Bun.which(tool)
    if (!real) throw new Error(`missing tool ${tool}`)
    symlinkSync(real, join(bin, tool))
  }
  return bin
}

export const mode = (p: string) => statSync(p).mode & 0o777
export const runDir = () => join(dir, 'run', BOT)
export const hookLog = () => readFileSync(join(dir, 'logs', 'hook.log'), 'utf8')

export const startInput = (source: string) => ({
  session_id: SESSION_ID, transcript_path: '/t.jsonl', cwd: '/p', hook_event_name: 'SessionStart', source,
})

/** A fresh temp tree for each test. Every script test file calls this first. */
export function useSentinelDir() {
  afterAll(() => {
    if (standInDir) rmSync(standInDir, { recursive: true, force: true })
    standInDir = undefined
    standIns.clear()
  })

  beforeEach(() => {
    outer = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-hook-')))
    dir = join(outer, 's')
    deployHook(dir)
  })

  afterEach(() => {
    rmSync(outer, { recursive: true, force: true })
  })
}
