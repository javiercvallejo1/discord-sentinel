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

// ── discord-approve.sh ──────────────────────────────────────────────────────

const USER = '4242'
const APPROVED = JSON.stringify([{ id: USER }])

// Records every call and answers from the environment, by kind of request.
const FAKE_CURL = `#!/bin/bash
printf 'CALL %s\\n' "$*" >>"$FAKE_CURL_LOG"
case "$*" in
  *"-X POST"*) printf '%s' "$FAKE_SEND"; exit "\${FAKE_SEND_EXIT:-0}" ;;
  *"-X PUT"* | *"-X PATCH"*) exit "\${FAKE_EDIT_EXIT:-0}" ;;
  *%F0%9F%91%8D*) sleep "\${FAKE_POLL_SLEEP:-0}"; printf '%s' "$FAKE_UP"; exit "\${FAKE_POLL_EXIT:-0}" ;;
  *%F0%9F%91%8E*) sleep "\${FAKE_POLL_SLEEP:-0}"; printf '%s' "$FAKE_DOWN"; exit "\${FAKE_POLL_EXIT:-0}" ;;
esac
exit 99
`

describe('discord-approve.sh', () => {
  function runApprove(stdin: unknown, env: Record<string, string> = {},
    opts: { path?: string; sentinelDir?: string } = {}) {
    const sentinelDir = opts.sentinelDir ?? dir
    const script = join(sentinelDir, 'discord-approve.sh')
    copyFileSync(join(import.meta.dir, 'discord-approve.sh'), script)
    chmodSync(script, 0o755)
    const fakeBin = join(outer, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    writeFileSync(join(fakeBin, 'curl'), FAKE_CURL, { mode: 0o755 })
    const log = join(outer, 'curl.log')
    rmSync(log, { force: true })
    const r = Bun.spawnSync([script], {
      stdin: Buffer.from(typeof stdin === 'string' ? stdin : JSON.stringify(stdin)),
      env: {
        PATH: `${fakeBin}:${opts.path ?? process.env.PATH ?? ''}`,
        HOME: dir,
        FAKE_CURL_LOG: log,
        FAKE_SEND: '{"id":"111"}',
        FAKE_UP: APPROVED,
        FAKE_DOWN: '[]',
        DISCORD_APPROVE_BOT_TOKEN: 'test-token',
        DISCORD_APPROVE_CHANNEL_ID: '999',
        DISCORD_APPROVE_USER_ID: USER,
        DISCORD_APPROVE_TIMEOUT: '1',
        DISCORD_APPROVE_POLL_INTERVAL: '1',
        ...env,
      },
      cwd: dir,
      timeout: 15_000, // a hang guard, well above the ~3 s the slowest case needs
    })
    const calls = existsSync(log) ? readFileSync(log, 'utf8').split(/^CALL /m).filter(Boolean) : []
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(), calls }
  }

  const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })
  const sent = (calls: string[]) => calls.filter(c => c.includes('-X POST'))
  const PUSH = bash('git push origin main')

  test('blocks when the send returns no message id', () => {
    const r = runApprove(PUSH, { FAKE_SEND: '{}' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('approval request could not be sent')
    expect(r.calls).toHaveLength(1)
  })

  for (const [name, env] of [
    ['curl fails', { FAKE_SEND: '', FAKE_SEND_EXIT: '7' }],
    ['curl fails after printing an id', { FAKE_SEND_EXIT: '28' }],
    ['the answer is not JSON', { FAKE_SEND: '<html>502</html>' }],
    ['the answer is empty', { FAKE_SEND: '' }],
    ['the answer is an error object', { FAKE_SEND: '{"message":"Missing Access","code":50001}' }],
    ['the id is not a Discord id', { FAKE_SEND: '{"id":"../../x"}' }],
  ] as const) {
    test(`blocks the send when ${name}`, () => {
      const r = runApprove(PUSH, env)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('approval request could not be sent')
    })
  }

  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    test(`${tool} on a sensitive path requests approval`, () => {
      const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path'
      const r = runApprove({ tool_name: tool, tool_input: { [key]: '/p/.env' } })
      expect(r.code).toBe(0)
      expect(sent(r.calls)).toHaveLength(1)
      expect(sent(r.calls)[0]).toContain('/channels/999/messages')
      expect(sent(r.calls)[0]).toContain(tool)
      expect(sent(r.calls)[0]).toContain('/p/.env')
    })
  }

  for (const input of [
    { tool_name: 'Edit', tool_input: { file_path: '/p/src/app.ts' } },
    { tool_name: 'Read', tool_input: { file_path: '/p/.env' } },
    bash('ls -la'),
  ]) {
    test(`${input.tool_name} ${JSON.stringify(input.tool_input)} passes without a request`, () => {
      const r = runApprove(input)
      expect(r.code).toBe(0)
      expect(r.calls).toEqual([])
    })
  }

  for (const command of ['git push origin main', 'psql -c "DROP TABLE users"', 'echo ok\nrm -rf build',
    'git push\n' + 'echo filler\n'.repeat(20000)]) {
    test(`Bash ${JSON.stringify(command.slice(0, 30))} (${command.length} chars) requests approval`, () => {
      const r = runApprove(bash(command))
      expect(r.code).toBe(0)
      expect(sent(r.calls)).toHaveLength(1)
    })
  }

  test('a rejection blocks, with the reason on stderr', () => {
    const r = runApprove(PUSH, { FAKE_UP: '[]', FAKE_DOWN: APPROVED })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('rejected')
    expect(r.stdout).toBe('')
  })

  test('a failing message edit changes neither outcome', () => {
    expect(runApprove(PUSH, { FAKE_EDIT_EXIT: '7' }).code).toBe(0)
    expect(runApprove(PUSH, { FAKE_EDIT_EXIT: '7', FAKE_UP: '[]', FAKE_DOWN: APPROVED }).code).toBe(2)
  })

  for (const [name, env] of [
    ['nobody reacts', { FAKE_UP: '[]' }],
    ['someone else reacts', { FAKE_UP: '[{"id":"1"}]' }],
    ['the poll returns nothing', { FAKE_UP: '', FAKE_DOWN: '' }],
    ['the poll returns an error object', { FAKE_UP: `{"id":"${USER}"}` }],
    ['the poll fails', { FAKE_UP: '', FAKE_DOWN: '', FAKE_POLL_EXIT: '7' }],
    ['the timeout is not a number', { DISCORD_APPROVE_TIMEOUT: 'soon', DISCORD_APPROVE_USER_ID: '1' }],
  ] as const) {
    test(`blocks when ${name}`, () => {
      const r = runApprove(PUSH, env)
      expect(r.code).toBe(2)
      expect(r.stderr).not.toBe('')
    })
  }

  test('slow answers from Discord count against the timeout', () => {
    const r = runApprove(PUSH, { FAKE_UP: '[]', FAKE_POLL_SLEEP: '1', DISCORD_APPROVE_TIMEOUT: '2' })
    expect(r.code).toBe(2)
    expect(r.calls.filter(c => c.includes('/reactions/') && !c.includes('-X PUT'))).toHaveLength(2)
  }, 20_000)

  const autoRejects = (calls: string[]) => sent(calls)[0].match(/Auto-rejects in (\d+)s/)?.[1]

  for (const [given, used] of [
    ['9999', '240'], ['241', '240'], ['1000', '240'], ['99999999999999999999', '240'],
    ['240', '240'], ['30', '30'],
  ]) {
    test(`a timeout of ${given} waits at most ${used}s`, () => {
      const r = runApprove(PUSH, { DISCORD_APPROVE_TIMEOUT: given })
      expect(r.code).toBe(0)
      expect(autoRejects(r.calls)).toBe(used)
    })
  }

  test('a long poll interval is capped, so one wait cannot outlast the hook', () => {
    const slept = join(outer, 'sleep.log')
    const fakeBin = join(outer, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    writeFileSync(join(fakeBin, 'sleep'), `#!/bin/bash\necho "$1" >>'${slept}'\n`, { mode: 0o755 })
    const r = runApprove(PUSH, { DISCORD_APPROVE_POLL_INTERVAL: '1000' })
    expect(r.code).toBe(0)
    // The first sleep is the hook's wait; later ones come from the fake curl.
    expect(readFileSync(slept, 'utf8').split('\n')[0]).toBe('10')
  })

  test('a zero poll interval still ends', () => {
    const r = runApprove(PUSH, { FAKE_UP: '[]', DISCORD_APPROVE_POLL_INTERVAL: '0' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('timed out')
  }, 20_000)

  for (const [name, input] of [
    ['malformed input', 'not json {'],
    ['empty input', ''],
    ['no tool name', '{}'],
    ['a Bash call without a command', '{"tool_name":"Bash","tool_input":{}}'],
    ['an Edit call without a path', '{"tool_name":"Edit","tool_input":{}}'],
  ]) {
    test(`blocks on ${name}`, () => {
      const r = runApprove(input)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('blocked')
      expect(r.calls).toEqual([])
    })
  }

  test('blocks when jq is missing', () => {
    const r = runApprove(bash('ls -la'), {}, { path: pathWithoutJq() })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('jq')
    expect(r.calls).toEqual([])
  })

  describe("the bot's own sleep command", () => {
    const SLEEPER = 'test-salesforce'
    const asBot = { DISCORD_BOT_NAME: SLEEPER }
    const sleepCommand = () => `touch '${dir}/run/${SLEEPER}/sleep'`

    for (const [name, wrap] of [
      ['exactly', (c: string) => c],
      ['with surrounding whitespace', (c: string) => `  \t${c} \n\n`],
    ] as const) {
      test(`passes without a request when given ${name}`, () => {
        const r = runApprove(bash(wrap(sleepCommand())), asBot)
        expect(r.code).toBe(0)
        expect(r.calls).toEqual([])
      })
    }

    for (const [name, wrap] of [
      ['a second command follows', (c: string) => `${c}; rm -rf /tmp/x`],
      ['a second line follows', (c: string) => `${c}\ngit push`],
      ['a command precedes', (c: string) => `rm -rf /tmp/x; ${c}`],
      ['another file is added', (c: string) => `${c} /tmp/force`],
      ['it targets another bot', (c: string) => c.replace(SLEEPER, 'test-force-other')],
      ['padding hides a second command', (c: string) => `${c}${' '.repeat(5000)}; reboot`],
    ] as const) {
      test(`still requests approval when ${name}`, () => {
        const r = runApprove(bash(wrap(sleepCommand())), asBot)
        expect(sent(r.calls)).toHaveLength(1)
      })
    }

    for (const [name, botName] of [['unset', ''], ['invalid', '../run/test-salesforce']]) {
      test(`there is no exemption when DISCORD_BOT_NAME is ${name}`, () => {
        const command = botName ? `touch '${dir}/run/${botName}/sleep'` : sleepCommand()
        const r = runApprove(bash(command), { DISCORD_BOT_NAME: botName })
        expect(sent(r.calls)).toHaveLength(1)
      })
    }

    test('matches what bot-hook.sh prints, even with an apostrophe in the directory', () => {
      const odd = join(outer, "o'brien force")
      deployHook(odd)
      const hook = runHook(['session-start', SLEEPER], startInput('resume'), { sentinelDir: odd })
      const command = hook.stdout.match(/run exactly: (.*)$/m)![1]
      const r = runApprove(bash(command), asBot, { sentinelDir: odd })
      expect(r.code).toBe(0)
      expect(r.calls).toEqual([])
    })
  })

  for (const unset of ['DISCORD_APPROVE_BOT_TOKEN', 'DISCORD_APPROVE_CHANNEL_ID', 'DISCORD_APPROVE_USER_ID']) {
    test(`stays inert without ${unset}`, () => {
      const r = runApprove(PUSH, { [unset]: '' })
      expect(r.code).toBe(0)
      expect(r.calls).toEqual([])
    })
  }
})

// ── install-daemon.sh and uninstall-daemon.sh ───────────────────────────────

describe('install and uninstall', () => {
  const REPO_PLUGIN = join(import.meta.dir, '..')
  let plugin: string // temporary copy of the plugin tree
  let home: string // temporary HOME, which must stay empty
  let target: string // temporary SENTINEL_DIR
  let tripwires: string

  type Entry = { src: string; dst: string; mode: number }
  const manifest = (): Entry[] =>
    readFileSync(join(plugin, 'sentinel', 'runtime-files.txt'), 'utf8')
      .split('\n')
      .map(line => line.replace(/#.*/, ''))
      .filter(line => line.trim())
      .map(line => {
        const [src, dst, mode] = line.split('\t')
        return { src, dst, mode: parseInt(mode, 8) }
      })

  beforeEach(() => {
    plugin = join(outer, 'plugin')
    home = join(outer, 'home')
    target = join(outer, 'install')
    tripwires = join(outer, 'tripwires')
    for (const d of [join(plugin, 'sentinel'), join(plugin, 'scripts'), home, tripwires]) {
      mkdirSync(d, { recursive: true })
    }
    copyFileSync(join(REPO_PLUGIN, 'sentinel', 'runtime-files.txt'), join(plugin, 'sentinel', 'runtime-files.txt'))
    for (const { src } of manifest()) {
      // A stand-in for a source that does not exist yet.
      if (existsSync(join(REPO_PLUGIN, src))) copyFileSync(join(REPO_PLUGIN, src), join(plugin, src))
      else writeFileSync(join(plugin, src), '#!/bin/bash\n')
      // Wrong on purpose: the installer has to apply the manifest's mode.
      chmodSync(join(plugin, src), 0o700)
    }
    for (const script of ['install-daemon.sh', 'uninstall-daemon.sh']) {
      copyFileSync(join(import.meta.dir, script), join(plugin, 'scripts', script))
      chmodSync(join(plugin, 'scripts', script), 0o755)
    }
    // Anything that would reach the service, Claude Code or the network records
    // the attempt instead.
    for (const tool of ['launchctl', 'systemctl', 'loginctl', 'claude', 'bun', 'curl']) {
      writeFileSync(join(tripwires, tool),
        `#!/bin/bash\necho "${tool} $*" >>'${join(outer, 'tripped.log')}'\n`, { mode: 0o755 })
    }
  })

  /** The only way these tests run the two scripts: all four switches set. */
  function run(script: string, args: string[] = []) {
    const r = Bun.spawnSync([script, ...args], {
      env: {
        PATH: `${tripwires}:${process.env.PATH ?? ''}`,
        HOME: home,
        SENTINEL_DIR: target,
        SENTINEL_SKIP_SERVICE: '1',
        SENTINEL_SKIP_DEPS: '1',
      },
      cwd: outer,
      timeout: 15_000,
    })
    expect(readdirSync(home)).toEqual([])
    expect(existsSync(join(outer, 'tripped.log'))).toBe(false)
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }
  const install = () => run(join(plugin, 'scripts', 'install-daemon.sh'), [plugin])
  const uninstall = () => run(join(plugin, 'scripts', 'uninstall-daemon.sh'))

  const put = (path: string, text: string, fileMode = 0o644) => {
    mkdirSync(join(target, path, '..'), { recursive: true })
    writeFileSync(join(target, path), text)
    chmodSync(join(target, path), fileMode)
  }
  const read = (path: string) => readFileSync(join(target, path), 'utf8')

  test('installs every manifest entry with its mode', () => {
    const r = install()
    expect(r.code).toBe(0)
    expect(manifest().length).toBeGreaterThanOrEqual(10)
    for (const { src, dst, mode: wanted } of manifest()) {
      expect([dst, read(dst)]).toEqual([dst, readFileSync(join(plugin, src), 'utf8')])
      expect([dst, mode(join(target, dst))]).toEqual([dst, wanted])
    }
  })

  test('creates private directories and bots.json', () => {
    install()
    for (const d of ['.', 'logs', 'run']) expect([d, mode(join(target, d))]).toEqual([d, 0o700])
    for (const d of ['locks', 'personalities']) expect(existsSync(join(target, d))).toBe(true)
    expect(mode(join(target, 'bots.json'))).toBe(0o600)
    expect(JSON.parse(read('bots.json'))).toEqual({ _config: { owner_id: '', default_project: '' } })
  })

  test('upgrades an existing install without touching user data', () => {
    chmodSync(outer, 0o755)
    put('bots.json', '{"_config":{"owner_id":"1"}}\n')
    put('personalities/x.md', 'me\n')
    put('sentinel-lock.sh', 'old\n', 0o755)
    put('session-start-hook.sh', 'old\n', 0o755)
    put('logs/a.log', 'a\n')
    put('logs/b.log', 'b\n')
    put('sentinel.ts', 'old\n', 0o600)
    chmodSync(join(target, 'logs'), 0o755)
    chmodSync(target, 0o755)

    expect(install().code).toBe(0)
    expect(install().code).toBe(0)

    expect(existsSync(join(target, 'sentinel-lock.sh'))).toBe(false)
    expect(existsSync(join(target, 'session-start-hook.sh'))).toBe(false)
    expect(read('bots.json')).toBe('{"_config":{"owner_id":"1"}}\n')
    expect(mode(join(target, 'bots.json'))).toBe(0o600)
    expect(read('personalities/x.md')).toBe('me\n')
    expect(read('sentinel.ts')).not.toBe('old\n')
    expect(mode(join(target, 'sentinel.ts'))).toBe(0o644)
    for (const f of ['logs/a.log', 'logs/b.log']) expect(mode(join(target, f))).toBe(0o600)
    expect(mode(join(target, 'logs'))).toBe(0o700)
    expect(mode(target)).toBe(0o700)
  })

  test('copies what the manifest says, skipping comments and blank lines', () => {
    writeFileSync(join(plugin, 'extra file.txt'), 'extra\n')
    writeFileSync(join(plugin, 'sentinel', 'runtime-files.txt'),
      '# a comment\n\nsentinel/runtime-files.txt\truntime-files.txt\t644\n' +
      '   # indented comment\nextra file.txt\textra\t600') // no final newline
    const r = install()
    expect(r.code).toBe(0)
    expect(read('extra')).toBe('extra\n')
    expect(mode(join(target, 'extra'))).toBe(0o600)
    expect(existsSync(join(target, 'sentinel.ts'))).toBe(false)
  })

  test('warns about a missing source and carries on', () => {
    rmSync(join(plugin, 'scripts', 'doctor.sh'))
    rmSync(join(plugin, 'scripts', 'add-bot.sh'))
    const r = install()
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('scripts/doctor.sh')
    expect(r.stderr).toContain('scripts/add-bot.sh')
    expect(existsSync(join(target, 'remove-bot'))).toBe(true)
  })

  test('fails clearly without a manifest', () => {
    rmSync(join(plugin, 'sentinel', 'runtime-files.txt'))
    const r = install()
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('runtime-files.txt')
  })

  for (const line of [
    'package.json\t../escape\t644',
    '../package.json\tpackage.json\t644',
    'package.json\tbots.json\t644',
    'package.json\tpackage.json',
    'package.json\tpackage.json\tu+x',
  ]) {
    test(`refuses the manifest line ${JSON.stringify(line)}`, () => {
      writeFileSync(join(plugin, 'sentinel', 'runtime-files.txt'), line + '\n')
      const r = install()
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain('runtime-files.txt')
      expect(existsSync(join(outer, 'escape'))).toBe(false)
    })
  }

  for (const [name, runUninstall] of [
    ['from the plugin', () => uninstall()],
    ['as the deployed copy', () => run(join(target, 'uninstall'))],
  ] as const) {
    test(`uninstall ${name} removes deployed files and keeps bot data`, () => {
      install()
      put('personalities/x.md', 'me\n')
      put('run/test-agent/session.json', '{}\n')
      put('logs/a.log', 'a\n')
      put('notes.txt', 'mine\n')
      const bots = read('bots.json')
      const deployed = manifest().map(e => e.dst)

      expect(runUninstall().code).toBe(0)

      expect(deployed.filter(f => existsSync(join(target, f)))).toEqual([])
      expect(read('bots.json')).toBe(bots)
      expect(read('personalities/x.md')).toBe('me\n')
      expect(read('run/test-agent/session.json')).toBe('{}\n')
      expect(read('logs/a.log')).toBe('a\n')
      expect(read('notes.txt')).toBe('mine\n')
    })
  }

  test('uninstall never removes bot data, whatever the deployed manifest says', () => {
    install()
    put('personalities/x.md', 'me\n')
    put('runtime-files.txt', 'a\tbots.json\t600\nb\tpersonalities/x.md\t644\nc\t../home\t644\n')
    expect(uninstall().code).toBe(0)
    expect(existsSync(join(target, 'bots.json'))).toBe(true)
    expect(read('personalities/x.md')).toBe('me\n')
  })

  test('uninstall ignores comments in the manifest', () => {
    install()
    put('keep', 'k\n')
    put('gone', 'g\n')
    put('also-gone', 'g\n')
    put('runtime-files.txt', '# x\tkeep\t644\n  #\tkeep\t644\n\na\tgone\t644 # note\nb\talso-gone\t644')
    expect(uninstall().code).toBe(0)
    expect(existsSync(join(target, 'keep'))).toBe(true)
    expect(existsSync(join(target, 'gone'))).toBe(false)
    expect(existsSync(join(target, 'also-gone'))).toBe(false)
  })

  test('uninstall of an install without a manifest uses the plugin manifest', () => {
    install()
    rmSync(join(target, 'runtime-files.txt'))
    expect(uninstall().code).toBe(0)
    expect(existsSync(join(target, 'sentinel.ts'))).toBe(false)
    expect(existsSync(join(target, 'bots.json'))).toBe(true)
  })
})
