// bot-hook.sh: sentinel commands, helpers and typed notes.
import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  BOT,
  SESSION_ID,
  outer,
  dir,
  runHook,
  pathWithoutJq,
  mode,
  runDir,
  hookLog,
  startInput,
  useSentinelDir,
  standIn,
} from './test-helpers.ts'

useSentinelDir()

// ── bot-hook.sh: the sentinel's own commands ────────────────────────────────

describe('v24 bot-hook.sh prompt (sentinel commands)', () => {
  const CHAT = '111222333444555666'
  const MSG = '999888777666555001'
  const OWNER = '100000000000000001'
  const tag = (ids: Record<string, string> = {}, source = 'plugin:discord:discord') => {
    const { chat_id = CHAT, message_id = MSG, user_id = OWNER } = ids
    return `<channel source="${source}" chat_id="${chat_id}" message_id="${message_id}" user="tester" user_id="${user_id}" ts="2026-12-03T18:08:52.534Z">`
  }
  const wrapped = (text: string, first = tag()) => `${first}\n${text}\n</channel>`
  const commandFile = () => join(runDir(), 'command.json')
  const BLOCK = '[discord-sentinel] This one message is a command the sentinel handles itself, and it answers the owner: do not reply to it and run no tool for it. It changes nothing else. If you were in the middle of other work when it arrived, carry on and finish that work, with the Discord replies it needs. If not, end your turn now.\n'

  // A curl that only records: reply_context must not be reached for a command.
  function runPrompt(prompt: string, path?: string) {
    const fakeBin = join(outer, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    standIn(join(fakeBin, 'curl'), '#!/bin/bash\necho called >>"$FAKE_CURL_LOG"\n')
    const curlLog = join(outer, 'curl')
    rmSync(curlLog, { force: true })
    const r = runHook(['prompt', BOT], { hook_event_name: 'UserPromptSubmit', prompt }, {
      path: path ?? `${fakeBin}:${process.env.PATH ?? ''}`,
      env: { SENTINEL_DISCORD_API: 'http://127.0.0.1:1/api/v10', DISCORD_BOT_TOKEN: 'test-reply-token', FAKE_CURL_LOG: curlLog },
    })
    expect([r.code, r.stderr]).toEqual([0, ''])
    return { stdout: r.stdout, curl: existsSync(curlLog) }
  }
  const request = () => JSON.parse(readFileSync(commandFile(), 'utf8'))

  test('records the command for the daemon and tells the model to leave it', () => {
    const before = Date.now()
    expect(runPrompt(wrapped('/model Opus[1m]'))).toEqual({ stdout: BLOCK, curl: false })
    const { at, ...rest } = request()
    expect(rest).toEqual({ chat_id: CHAT, message_id: MSG, user_id: OWNER, text: '/model Opus[1m]' })
    expect(Math.abs(Date.parse(at) - before)).toBeLessThan(10_000)
    expect(mode(commandFile())).toBe(0o600)
    expect(readdirSync(runDir())).toEqual(['command.json'])
    expect(hookLog()).toContain(`hook=prompt bot=${BOT} command=recorded`)
  })

  test('takes each command in any case, with whatever follows it', () => {
    for (const text of ['/status', '  /EFFORT max', '/Model', '/effort\nhigh', '/status $(touch pwned) "q" \\n %s', '/compact', '/Goal ship it', '/goal clear']) {
      expect(runPrompt(wrapped(text)).stdout).toBe(BLOCK)
      expect(request().text).toBe(text)
    }
    expect(readdirSync(dir).sort()).toEqual(['bot-hook.sh', 'logs', 'run'])
  })

  test('keeps the first 2000 characters', () => {
    runPrompt(wrapped('/model ' + 'é'.repeat(3000)))
    expect([...request().text]).toHaveLength(2000)
  })

  test('leaves every other message alone', () => {
    for (const prompt of [
      wrapped('/modelx opus'), wrapped('/goalx'), wrapped('/compacted'), wrapped('/sleep'), wrapped('please /status'), wrapped('hello\n/status'), '/status',
      wrapped('/status', tag({}, 'plugin:other:other')),
      wrapped('/status', tag({ user_id: '42' })), wrapped('/status', tag({ chat_id: '12' })), wrapped('/status', tag({ message_id: 'x' })),
      // Another message queued behind it must not be dropped with it.
      `${wrapped('/status')}\n${wrapped('and this')}`,
    ]) {
      expect(runPrompt(prompt).stdout).not.toContain('sentinel handles')
      expect(existsSync(commandFile())).toBe(false)
    }
  })

  test('does nothing without jq', () => {
    expect(runPrompt(wrapped('/status'), pathWithoutJq()).stdout).toBe('')
    expect(existsSync(runDir())).toBe(false)
  })
})

// ── bot-hook.sh: a helper's hooks are not the bot's ─────────────────────────

describe('v24 bot-hook.sh helpers', () => {
  const lockFile = () => join(dir, 'locks', `${BOT}.lock`)
  const sleepers: Array<ReturnType<typeof Bun.spawn>> = []
  const lock = (content: string) => {
    mkdirSync(join(dir, 'locks'), { recursive: true })
    writeFileSync(lockFile(), `${content}\n`)
  }
  /** A live process that is on no chain of the hook: the bot, seen from a helper. */
  const elsewhere = () => {
    const child = Bun.spawn(['sleep', '30'])
    sleepers.push(child)
    lock(String(child.pid))
  }
  beforeEach(() => {
    mkdirSync(runDir(), { recursive: true })
    writeFileSync(join(runDir(), 'wake.txt'), 'the waking message')
    writeFileSync(join(runDir(), 'stopped-at'), '')
  })
  afterEach(() => { for (const child of sleepers.splice(0)) child.kill() })

  /**
   * Run the hook as a child of a bash standing in for claude, started with
   * `flags`. `before` runs in that bash first: `echo $$ >"$LOCK"` makes it the bot.
   */
  function under(event: string, opts: { flags?: string[]; before?: string; input?: object; env?: Record<string, string>; path?: string; script?: string } = {}) {
    const script = opts.script ?? `${opts.before ?? ':'}; /bin/bash "$HOOK" ${event} ${BOT}; true`
    mkdirSync(join(dir, 'locks'), { recursive: true })
    const r = Bun.spawnSync(['bash', '-c', script, 'claude', ...(opts.flags ?? [])], {
      stdin: Buffer.from(JSON.stringify(opts.input ?? startInput('startup'))),
      env: { PATH: opts.path ?? process.env.PATH ?? '', HOME: dir, HOOK: join(dir, 'bot-hook.sh'), LOCK: lockFile(), ...opts.env },
      cwd: dir,
    })
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ''])
    return r.stdout.toString()
  }
  const AGENT = ['--agent-id', 'a1@test-team', '--agent-name', 'a1', '--parent-session-id', SESSION_ID]
  const asBot = { DISCORD_BOT_NAME: BOT }  // As the spawn wrapper exports it
  const logLine = `bot=${BOT} helper=ignored`

  /** Nothing printed and nothing written but the log line. */
  const ignored = (event: string, opts: Parameters<typeof under>[1] = {}) => {
    rmSync(join(dir, 'logs'), { recursive: true, force: true })
    expect(under(event, opts)).toBe('')
    expect(readdirSync(runDir()).sort()).toEqual(['stopped-at', 'wake.txt'])
    expect(hookLog().split('\n').filter(Boolean).map(l => l.replace(/^\S+ /, ''))).toEqual([`hook=${event} ${logLine}`])
  }
  /** The session-start of the bot's own process: the DM is delivered and the pin written. */
  const taken = (opts: Parameters<typeof under>[1] = {}) => {
    const out = under('session-start', opts)
    expect(out).toContain('the waking message')
    expect(existsSync(join(runDir(), 'ready'))).toBe(true)
    writeFileSync(join(runDir(), 'wake.txt'), 'the waking message')
    rmSync(join(runDir(), 'ready'))
  }

  for (const event of ['session-start', 'stop', 'stop-failure', 'prompt']) {
    test(`${event}: a hook that does not descend from the locked process does nothing`, () => {
      elsewhere()
      ignored(event)
    })

    test(`${event}: a hook under a process started with --agent-id does nothing`, () => {
      ignored(event, { flags: AGENT, env: asBot })
    })
  }

  test('a process re-parented away from the bot is a helper', async () => {
    elsewhere()
    const out = join(outer, 'detached')
    under('session-start', { script: `( sleep 0.3; /bin/bash "$HOOK" session-start ${BOT} >'${out}.tmp'; mv '${out}.tmp' '${out}' ) >/dev/null 2>&1 </dev/null &` })
    for (let i = 0; i < 100 && !existsSync(out); i++) await Bun.sleep(50)
    expect(readFileSync(out, 'utf8')).toBe('')
    expect(existsSync(join(runDir(), 'ready'))).toBe(false)
  })

  test('an agent inside the bot\'s own process is a helper, by the agent_id of the input', () => {
    ignored('stop', { before: 'echo $$ >"$LOCK"', input: { agent_id: 'agent-7' } })
    for (const agent_id of ['', 7, null]) taken({ before: 'echo $$ >"$LOCK"', input: { ...startInput('startup'), agent_id } })
  })

  test('the locked process and what it starts is the bot, whatever is above it', () => {
    taken({ before: 'echo $$ >"$LOCK"' })
    taken({ script: `echo $$ >"$LOCK"; bash -c '/bin/bash "$HOOK" session-start ${BOT}; true'; true` })
    taken({ flags: AGENT, script: `bash -c 'echo $$ >"$LOCK"; /bin/bash "$HOOK" session-start ${BOT}; true'; true` })
  })

  test('a prompt that mentions --agent-id does not make a helper', () => {
    // The locked process is above the one with the prompt, so its command line is read.
    taken({ script: `echo $$ >"$LOCK"; bash -c '/bin/bash "$HOOK" session-start ${BOT}; true' claude --channels x -- 'start a helper with --agent-id please'; true` })
  })

  test('with no lock and no bot environment there is nothing to judge by', () => {
    taken({ flags: AGENT })
  })

  test('in every doubtful case it is the bot', () => {
    const dead = Bun.spawnSync(['bash', '-c', 'echo $$']).stdout.toString().trim()
    for (const content of [dead, 'not a pid', '', '-1']) {
      lock(content)
      taken()
    }
    elsewhere()
    // No ps: the chain cannot be seen.
    const bin = pathWithoutJq()
    symlinkSync(Bun.which('jq')!, join(bin, 'jq'))
    symlinkSync(Bun.which('awk')!, join(bin, 'awk'))
    symlinkSync(Bun.which('bash')!, join(bin, 'bash'))
    taken({ path: bin })
    // A chain longer than the walk goes.
    taken({ script: `f() { if [ "$1" -gt 0 ]; then ( f $(($1 - 1)); true ); else /bin/bash "$HOOK" session-start ${BOT}; true; fi; }; f 35` })
  })

  test('a prompt of the bot ends its idle state, whatever the prompt is', () => {
    writeFileSync(join(runDir(), 'turn-ended'), '')
    for (const prompt of ['typed text', '<channel source="plugin:other:other">\nx\n</channel>']) {
      writeFileSync(join(runDir(), 'stopped-at'), '')
      under('prompt', { before: 'echo $$ >"$LOCK"', input: { prompt } })
      expect(readdirSync(runDir()).sort()).toEqual(['prompted', 'turn-ended', 'wake.txt'])
    }
  })
})

// ── bot-hook.sh: a note typed into an awake bot ─────────────────────────────

describe('v242 bot-hook.sh prompt (typed note)', () => {
  const LINE = '[discord-sentinel] A note is due.'
  const BLOCK = 'chat_id: 200000000000000002\nnotes: 1\n=== NOTE 1 OF 1 ===\ntext:\n> $(touch pwned) %s \\n\n=== END OF NOTE 1 ==='
  const prompt = (text: string, sentinelDir = dir) => runHook(['prompt', BOT], { prompt: text }, { sentinelDir })
  const file = (name: string) => join(runDir(), name)
  beforeEach(() => { mkdirSync(runDir(), { recursive: true }) })

  test.skipIf(!Bun.which('jq'))('hands over note.txt and leaves the receipt', () => {
    writeFileSync(file('note.txt'), BLOCK)
    utimesSync(file('note.txt'), new Date(0), new Date(0))
    const r = prompt(`  ${LINE}\n`)
    expect([r.code, r.stderr]).toEqual([0, ''])
    expect(r.stdout).toStartWith('[discord-sentinel] The sentinel typed that line')
    expect(r.stdout).toContain('If you were in the middle of other work, finish that too, with the Discord replies it needs.')
    expect(r.stdout).toEndWith(`=== WAKE MESSAGE ===\n${BLOCK}\n=== END WAKE MESSAGE ===\n`)
    expect(existsSync(file('note.txt'))).toBe(false)
    expect(readFileSync(file('note.taken'), 'utf8')).toBe(BLOCK)
    expect(statSync(file('note.taken')).mtimeMs).toBeGreaterThan(Date.now() - 60_000)  // the time of the receipt
    expect(hookLog()).toContain('note=delivered')
  })

  test.skipIf(!Bun.which('jq'))('says there is none when note.txt is gone', () => {
    const r = prompt(LINE)
    expect(r.stdout).toBe('[discord-sentinel] The sentinel typed that line, but there is no note to hand over: change nothing and carry on with what you were doing; if you were doing nothing, end your turn now.\n')
    expect(existsSync(file('note.taken'))).toBe(false)
  })

  test('takes nothing for a prompt that says more than the line', () => {
    writeFileSync(file('note.txt'), BLOCK)
    for (const text of [`${LINE} and more`, `say ${LINE}`, `${LINE}\n${LINE}`, `<channel source="plugin:discord:discord">\n${LINE}\n</channel>`]) {
      expect(prompt(text).stdout).not.toContain('sentinel typed')
      expect(existsSync(file('note.txt'))).toBe(true)
    }
  })

  test('a helper takes no note', () => {
    writeFileSync(file('note.txt'), BLOCK)
    runHook(['prompt', BOT], { prompt: LINE, agent_id: 'agent-1' })
    expect(existsSync(file('note.txt'))).toBe(true)
    expect(existsSync(file('note.taken'))).toBe(false)
  })
})

// ── bot-hook.sh: a goal typed into an awake bot ─────────────────────────────

describe.skipIf(!Bun.which('jq'))('v26 bot-hook.sh prompt (typed goal)', () => {
  const CHAT = '200000000000000002'
  const LINE = '/goal ship "it" $(touch pwned) %s \\n — año'
  const file = (name: string) => join(runDir(), name)
  const goalFile = (value: unknown = { line: LINE, chat_id: CHAT }) =>
    writeFileSync(file('goal.json'), typeof value === 'string' ? value : JSON.stringify(value))
  const prompt = (text: string) => runHook(['prompt', BOT], { prompt: text })
  beforeEach(() => { mkdirSync(runDir(), { recursive: true }) })

  test('tells the bot to report to that chat, once', () => {
    goalFile()
    const r = prompt(LINE)
    expect([r.code, r.stderr]).toEqual([0, ''])
    expect(r.stdout).toBe(`[discord-sentinel] The owner set this goal from Discord. When it is met, or as soon as you find that it cannot be, tell them the result with the Discord reply tool, chat_id ${CHAT}.\n`)
    expect(existsSync(file('goal.json'))).toBe(false)
    expect(existsSync(file('goal.taken'))).toBe(true)
    expect(hookLog()).toContain('goal=delivered')
    expect(prompt(LINE).stdout).toBe('')
  })

  test('says nothing for a goal the sentinel did not type', () => {
    expect(prompt(LINE).stdout).toBe('')  // Typed at the terminal: no file
    goalFile()
    for (const text of ['/goal something else', `${LINE} and more`, `say ${LINE}`, `<channel source="plugin:discord:discord">\n${LINE}\n</channel>`]) {
      expect(prompt(text).stdout).not.toContain('set this goal')
    }
    expect(existsSync(file('goal.json'))).toBe(true)
  })

  test('nor for a file that is not one, or a chat id that is none', () => {
    for (const value of ['{', { line: LINE }, { line: LINE, chat_id: 'x\ny' }, { line: LINE, chat_id: 12 }]) {
      goalFile(value)
      const r = prompt(LINE)
      expect([r.code, r.stderr, r.stdout]).toEqual([0, '', ''])
    }
  })
})
