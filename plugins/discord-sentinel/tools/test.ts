// bun run test [--jobs N] [text]
// Builds, then runs each *.test.ts file (those whose name contains <text>) in its own
// `bun test` process with its own SENTINEL_DIR, a few at once.
import { spawn, spawnSync } from 'child_process'
import { mkdtempSync, rmSync, statSync } from 'fs'
import { availableParallelism, tmpdir } from 'os'
import { join } from 'path'

const TEST_TIMEOUT_MS = 30_000       // per test: starting processes is slow on a busy machine
const FILE_LIMIT_MS = 10 * 60_000    // per file

const root = join(import.meta.dir, '..')
let jobs = Math.min(5, Math.max(1, Math.floor(availableParallelism() / 3)))
const filters: string[] = []
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--jobs') jobs = Number(args[++i])
  else filters.push(args[i]!)
}
if (!Number.isInteger(jobs) || jobs < 1 || filters.length > 1 || filters[0]?.startsWith('-')) {
  console.error('usage: bun run test [--jobs N] [text in the file name]')
  process.exit(2)
}

if (spawnSync(process.execPath, ['run', 'build'], { cwd: root, stdio: 'inherit' }).status !== 0) process.exit(1)

const files = [...new Bun.Glob('**/*.test.ts').scanSync({ cwd: root })]
  .filter(f => !f.includes('node_modules') && f.includes(filters[0] ?? ''))
  // The biggest first, so that a slow file does not start last.
  .sort((a, b) => statSync(join(root, b)).size - statSync(join(root, a)).size)
if (!files.length) {
  console.error(`no test file name contains "${filters[0]}"`)
  process.exit(1)
}

const running = new Set<number>()
// Each child leads its own process group, so that what it started dies with it.
const kill = (pid: number) => { try { process.kill(-pid, 'SIGKILL') } catch {} }
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => { running.forEach(kill); process.exit(130) })
}

type Result = { file: string; tests: number; problem: string; output: string }

function run(file: string): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), 'sentinel-test-'))
  const started = Date.now()
  const child = spawn(process.execPath, ['test', `./${file}`, '--timeout', String(TEST_TIMEOUT_MS)], {
    cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SENTINEL_DIR: dir, NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  const pid = child.pid!
  running.add(pid)
  let output = ''
  child.stdout.on('data', d => { output += d })
  child.stderr.on('data', d => { output += d })
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; kill(pid) }, FILE_LIMIT_MS)
  return new Promise(done => child.on('close', code => {
    clearTimeout(timer)
    running.delete(pid)
    rmSync(dir, { recursive: true, force: true })
    const count = (word: string) => Number(output.match(new RegExp(`^ *(\\d+) ${word}$`, 'm'))?.[1] ?? 0)
    const tests = count('pass') + count('fail')
    const problem = timedOut ? `timed out after ${FILE_LIMIT_MS / 60_000} minutes (check "screen -ls" for test- sessions)`
      : code !== 0 ? `failed (exit ${code})`
      : tests === 0 ? 'ran no tests'
      : ''
    const skipped = count('skip')
    console.log(`${problem ? 'FAIL' : 'ok  '} ${file}  ${tests} tests${skipped ? `, ${skipped} skipped` : ''}  ` +
      `${Math.round((Date.now() - started) / 1000)}s${problem ? `  ${problem}` : ''}`)
    done({ file, tests, problem, output })
  }))
}

const queue = [...files]
const results: Result[] = []
await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, async () => {
  for (let file; (file = queue.shift());) results.push(await run(file))
}))

const failed = results.filter(r => r.problem)
for (const r of failed) {
  console.log(`\n──── ${r.file}: ${r.problem}`)
  console.log(r.output.split('\n').filter(line => !/^(\(pass\)|\(skip\)|✓|»)/.test(line)).join('\n').trim())
}
console.log(`\n${results.reduce((n, r) => n + r.tests, 0)} tests in ${results.length} test file${results.length === 1 ? '' : 's'}, ` +
  `${failed.length ? `${failed.length} FAILED` : 'all passed'}`)
process.exit(failed.length ? 1 : 0)
