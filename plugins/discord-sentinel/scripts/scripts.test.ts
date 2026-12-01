import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BOT = 'test-agent'
const SESSION_ID = '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9'
const PERSONALITY = 'You are Testy, a bot with "quotes", `backticks` and $HOME left alone.'

// `outer` holds only `dir`, so a test can prove nothing escaped $SENTINEL_DIR.
let outer: string
let dir: string

/** Copy bot-hook.sh into `target`, which then plays the role of $SENTINEL_DIR. */
function deployHook(target: string) {
  mkdirSync(target, { recursive: true })
  copyFileSync(join(import.meta.dir, 'bot-hook.sh'), join(target, 'bot-hook.sh'))
  chmodSync(join(target, 'bot-hook.sh'), 0o755)
}

beforeEach(() => {
  outer = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-hook-')))
  dir = join(outer, 's')
  deployHook(dir)
})

afterEach(() => {
  rmSync(outer, { recursive: true, force: true })
})

function runHook(args: string[], stdin: unknown, opts: { sentinelDir?: string; path?: string } = {}) {
  const sentinelDir = opts.sentinelDir ?? dir
  const input = typeof stdin === 'string' ? stdin : JSON.stringify(stdin)
  const r = Bun.spawnSync([join(sentinelDir, 'bot-hook.sh'), ...args], {
    stdin: Buffer.from(input),
    // HOME points inside the temp tree: the hook must never need the real one.
    env: { PATH: opts.path ?? process.env.PATH ?? '', HOME: sentinelDir },
    cwd: sentinelDir,
  })
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

function writePersonality(sentinelDir = dir) {
  mkdirSync(join(sentinelDir, 'personalities'), { recursive: true })
  writeFileSync(join(sentinelDir, 'personalities', `${BOT}.md`), PERSONALITY + '\n')
}

/** A PATH holding the basic tools the hook uses, but no jq. */
function pathWithoutJq(): string {
  const bin = join(outer, 'bin')
  mkdirSync(bin)
  for (const tool of ['cat', 'date', 'mkdir', 'mv', 'touch', 'rm', 'dirname', 'mktemp', 'sed']) {
    const real = Bun.which(tool)
    if (!real) throw new Error(`missing tool ${tool}`)
    symlinkSync(real, join(bin, tool))
  }
  return bin
}

const mode = (p: string) => statSync(p).mode & 0o777
const runDir = () => join(dir, 'run', BOT)
const hookLog = () => readFileSync(join(dir, 'logs', 'hook.log'), 'utf8')

function sessionInstructions(sentinelDir = dir): string {
  return [
    '=== SESSION INSTRUCTIONS ===',
    `You are running as the Discord bot '${BOT}'. Messages reach you through the Discord channel; answer with the Discord reply tool.`,
    `If the user sends '/sleep' or asks you to go to sleep: reply with a short goodbye in character, then run exactly: touch '${sentinelDir}/run/${BOT}/sleep'`,
    'The sentinel ends the session a few seconds later. Do not run anything else after that.',
    '=== END SESSION INSTRUCTIONS ===',
  ].join('\n')
}

const startInput = (source: string) => ({
  session_id: SESSION_ID, transcript_path: '/t.jsonl', cwd: '/p', hook_event_name: 'SessionStart', source,
})

describe('bot-hook.sh session-start', () => {
  test('writes session.json privately', () => {
    const r = runHook(['session-start', BOT], startInput('resume'))
    expect(r.code).toBe(0)
    const file = join(runDir(), 'session.json')
    const pin = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(pin).sort()).toEqual(['at', 'session_id', 'source', 'transcript_path'])
    expect(pin.session_id).toBe(SESSION_ID)
    expect(pin.transcript_path).toBe('/t.jsonl')
    expect(pin.source).toBe('resume')
    expect(pin.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(mode(file)).toBe(0o600)
    expect(mode(runDir())).toBe(0o700)
    // no temp file left behind
    expect(readdirSync(runDir())).toEqual(['session.json'])
  })

  test('rewrites session.json on a later start', () => {
    runHook(['session-start', BOT], startInput('startup'))
    const file = join(runDir(), 'session.json')
    const old = new Date('2020-01-01T00:00:00Z')
    utimesSync(file, old, old)
    runHook(['session-start', BOT], startInput('compact'))
    expect(JSON.parse(readFileSync(file, 'utf8')).source).toBe('compact')
    expect(statSync(file).mtimeMs).toBeGreaterThan(old.getTime())
  })

  for (const source of ['startup', 'resume', 'compact', 'clear']) {
    test(`injects identity and session instructions (source ${source})`, () => {
      writePersonality()
      const r = runHook(['session-start', BOT], startInput(source))
      expect(r.code).toBe(0)
      expect(r.stdout).toContain(`=== BOT IDENTITY ===\n\n${PERSONALITY}\n`)
      expect(r.stdout.indexOf('=== END BOT IDENTITY ===')).toBeGreaterThan(r.stdout.indexOf(PERSONALITY))
      expect(r.stdout).toContain(sessionInstructions())
      expect(r.stdout).toContain(`touch '${dir}/run/${BOT}/sleep'`)
      expect(r.stdout).not.toContain('ready message')
      expect(r.stdout).not.toContain('kill $PPID')
      expect(r.stdout).not.toContain('FIRST-RUN')
    })
  }

  for (const source of ['startup', 'resume']) {
    test(`without a personality, ${source} runs the interview`, () => {
      const r = runHook(['session-start', BOT], startInput(source))
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('=== FIRST-RUN SETUP ===')
      expect(r.stdout).toContain(`${dir}/personalities/${BOT}.md`)
      expect(r.stdout).toContain(sessionInstructions())
      expect(r.stdout).not.toContain('FIRST session')
      expect(r.stdout).not.toContain('ready message')
      expect(r.stdout).not.toContain('kill $PPID')
      expect(hookLog()).toContain(`source=${source} action=first-run`)
    })
  }

  for (const source of ['compact', 'clear', 'something-else']) {
    test(`without a personality, ${source} prints only the session instructions`, () => {
      const r = runHook(['session-start', BOT], startInput(source))
      expect(r.stdout).toBe(sessionInstructions() + '\n')
      expect(hookLog()).toContain('action=instructions')
    })
  }

  test('adds one line to hook.log', () => {
    writePersonality()
    runHook(['session-start', BOT], startInput('resume'))
    const lines = hookLog().split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z hook=session-start bot=test-agent source=resume action=inject$/)
    expect(mode(join(dir, 'logs', 'hook.log'))).toBe(0o600)
    expect(mode(join(dir, 'logs'))).toBe(0o700)
  })

  test('a hostile source value cannot forge log lines', () => {
    runHook(['session-start', BOT], startInput('resume\n2026-01-01T00:00:00Z hook=forged'))
    expect(hookLog().split('\n').filter(Boolean)).toHaveLength(1)
    expect(hookLog()).toContain('source=unknown')
  })

  test('quotes the sleep path when the directory contains an apostrophe', () => {
    const odd = join(outer, "o'brien dir")
    deployHook(odd)
    const r = runHook(['session-start', BOT], startInput('resume'), { sentinelDir: odd })
    const command = r.stdout.match(/run exactly: (.*)$/m)![1]
    expect(Bun.spawnSync(['bash', '-c', command]).exitCode).toBe(0)
    expect(existsSync(join(odd, 'run', BOT, 'sleep'))).toBe(true)
  })

  for (const [name, input] of [['malformed', 'not json {'], ['empty', ''], ['without a session id', '{"source":"resume"}']]) {
    test(`${name} stdin exits 0, still injects, and keeps the previous pin`, () => {
      writePersonality()
      runHook(['session-start', BOT], startInput('startup'))
      const before = readFileSync(join(runDir(), 'session.json'), 'utf8')
      const r = runHook(['session-start', BOT], input)
      expect(r.code).toBe(0)
      expect(r.stdout).toContain(PERSONALITY)
      expect(r.stdout).toContain(sessionInstructions())
      expect(readFileSync(join(runDir(), 'session.json'), 'utf8')).toBe(before)
      expect(readdirSync(runDir())).toEqual(['session.json'])
    })
  }

  test('without jq it still prints identity and instructions', () => {
    writePersonality()
    const r = runHook(['session-start', BOT], startInput('resume'), { path: pathWithoutJq() })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(PERSONALITY)
    expect(r.stdout).toContain(sessionInstructions())
    expect(existsSync(join(runDir(), 'session.json'))).toBe(false)
  })
})

describe('bot-hook.sh stop', () => {
  const idle = { session_id: SESSION_ID, background_tasks: [], session_crons: [] }
  const stoppedAt = () => join(runDir(), 'stopped-at')

  test('an idle stop creates an empty private stopped-at', () => {
    const r = runHook(['stop', BOT], idle)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(readFileSync(stoppedAt(), 'utf8')).toBe('')
    expect(mode(stoppedAt())).toBe(0o600)
    expect(mode(runDir())).toBe(0o700)
  })

  test('a later stop moves the mtime forward', () => {
    runHook(['stop', BOT], idle)
    const old = new Date('2020-01-01T00:00:00Z')
    utimesSync(stoppedAt(), old, old)
    runHook(['stop', BOT], idle)
    expect(statSync(stoppedAt()).mtimeMs).toBeGreaterThan(old.getTime())
  })

  for (const [name, input] of [
    ['a background task', { ...idle, background_tasks: [{ id: 'b1' }] }],
    ['a session cron', { ...idle, session_crons: [{ id: 'c1' }] }],
    ['malformed stdin', 'not json {'],
    ['empty stdin', ''],
  ] as const) {
    test(`${name} removes an existing stopped-at`, () => {
      runHook(['stop', BOT], idle)
      const r = runHook(['stop', BOT], input)
      expect(r.code).toBe(0)
      expect(existsSync(stoppedAt())).toBe(false)
    })
  }

  test('without jq no stopped-at is left', () => {
    runHook(['stop', BOT], idle)
    const r = runHook(['stop', BOT], idle, { path: pathWithoutJq() })
    expect(r.code).toBe(0)
    expect(existsSync(stoppedAt())).toBe(false)
  })
})

describe('bot-hook.sh stop-failure', () => {
  test('writes failure.json and touches stopped-at', () => {
    const r = runHook(['stop-failure', BOT, 'rate_limit'], { session_id: SESSION_ID })
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    const file = join(runDir(), 'failure.json')
    const failure = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(failure).sort()).toEqual(['at', 'error_type'])
    expect(failure.error_type).toBe('rate_limit')
    expect(failure.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(mode(file)).toBe(0o600)
    expect(mode(join(runDir(), 'stopped-at'))).toBe(0o600)
    expect(readdirSync(runDir()).sort()).toEqual(['failure.json', 'stopped-at'])
    expect(hookLog()).toContain('hook=stop-failure bot=test-agent type=rate_limit action=record')
  })

  test('needs neither jq nor valid stdin', () => {
    const r = runHook(['stop-failure', BOT, 'billing_error'], 'junk', { path: pathWithoutJq() })
    expect(r.code).toBe(0)
    expect(JSON.parse(readFileSync(join(runDir(), 'failure.json'), 'utf8')).error_type).toBe('billing_error')
  })

  for (const type of ['', 'a"b', 'x y']) {
    test(`ignores an invalid failure type ${JSON.stringify(type)}`, () => {
      const r = runHook(['stop-failure', BOT, type], {})
      expect(r.code).toBe(0)
      expect(existsSync(join(runDir(), 'failure.json'))).toBe(false)
    })
  }
})

describe('bot-hook.sh refuses bad input', () => {
  for (const bad of ['../x', '', 'a b', '-lead', 'a/b', '..', 'x'.repeat(65), 'tést-agent', 'test-agent\n../x']) {
    test(`bot name ${JSON.stringify(bad)} writes nothing`, () => {
      for (const args of [['session-start', bad], ['stop', bad], ['stop-failure', bad, 'rate_limit']]) {
        const r = runHook(args, startInput('startup'))
        expect(r.code).toBe(0)
        expect(r.stdout).toBe('')
      }
      expect(readdirSync(dir)).toEqual(['bot-hook.sh'])
      expect(readdirSync(outer)).toEqual(['s'])
    })
  }

  test('an unknown event or no arguments writes nothing', () => {
    for (const args of [['bogus', BOT], [] as string[]]) {
      const r = runHook(args, startInput('startup'))
      expect(r.code).toBe(0)
      expect(r.stdout).toBe('')
    }
    expect(readdirSync(dir)).toEqual(['bot-hook.sh'])
  })
})
