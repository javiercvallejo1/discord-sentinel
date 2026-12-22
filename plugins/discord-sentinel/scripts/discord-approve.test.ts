// discord-approve.sh.
import { describe, expect, test, beforeEach } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { outer, dir, deployHook, runHook, pathWithoutJq, startInput, useSentinelDir, standIn } from './test-helpers.ts'

useSentinelDir()

// ── discord-approve.sh ──────────────────────────────────────────────────────

const USER = '4242'
const APPROVED = JSON.stringify([{ id: USER }])

// Records every call and answers from the environment, by kind of request.
const FAKE_CURL = `#!/bin/bash
printf 'CALL %s\\n' "$*" >>"$FAKE_CURL_LOG"
case "$*" in *"--config -"*) cat >>"$FAKE_CURL_LOG.stdin" ;; esac
case "$*" in
  *"-X POST"*) printf '%s' "$FAKE_SEND"; exit "\${FAKE_SEND_EXIT:-0}" ;;
  *"-X PUT"* | *"-X PATCH"*) exit "\${FAKE_EDIT_EXIT:-0}" ;;
  *%F0%9F%91%8D*) [ -z "$FAKE_POLL_SLEEP" ] || sleep "$FAKE_POLL_SLEEP"; printf '%s' "$FAKE_UP"; exit "\${FAKE_POLL_EXIT:-0}" ;;
  *%F0%9F%91%8E*) [ -z "$FAKE_POLL_SLEEP" ] || sleep "$FAKE_POLL_SLEEP"; printf '%s' "$FAKE_DOWN"; exit "\${FAKE_POLL_EXIT:-0}" ;;
esac
exit 99
`

describe('discord-approve.sh', () => {
  function runApprove(stdin: unknown, env: Record<string, string> = {},
    opts: { path?: string; sentinelDir?: string; direct?: boolean } = {}) {
    const sentinelDir = opts.sentinelDir ?? dir
    const script = join(sentinelDir, 'discord-approve.sh')
    copyFileSync(join(import.meta.dir, 'discord-approve.sh'), script)
    chmodSync(script, 0o755)
    const fakeBin = join(outer, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    standIn(join(fakeBin, 'curl'), FAKE_CURL)
    const log = join(outer, 'curl.log')
    rmSync(log, { force: true })
    rmSync(`${log}.stdin`, { force: true })
    // One test runs it directly, for the shebang and the mode.
    const r = Bun.spawnSync(opts.direct ? [script] : ['/bin/bash', script], {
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
    const curlStdin = existsSync(`${log}.stdin`) ? readFileSync(`${log}.stdin`, 'utf8') : ''
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(), calls, curlStdin }
  }

  const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })
  const sent = (calls: string[]) => calls.filter(c => c.includes('-X POST'))
  const PUSH = bash('git push origin main')

  for (const [name, env] of [['approved', {}], ['timed out', { FAKE_UP: '[]' }]] as const) {
    test(`every request carries the token on stdin, never as an argument (${name})`, () => {
      const r = runApprove(PUSH, env)
      // send, two reactions, at least one poll, final edit
      expect(r.calls.length).toBeGreaterThanOrEqual(5)
      for (const call of r.calls) {
        expect(call).not.toContain('test-token')
        expect(call).toContain('--config -')
        expect(call).toContain('--max-time 10')
      }
      expect(r.curlStdin).toBe('header = "Authorization: Bot test-token"\n'.repeat(r.calls.length))
    })
  }

  for (const token of ['a b', 'a"b', 'a\\b', 'a\nurl = "http://x"']) {
    test(`blocks without a request on the malformed token ${JSON.stringify(token)}`, () => {
      const r = runApprove(PUSH, { DISCORD_APPROVE_BOT_TOKEN: token })
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('token')
      expect(r.calls).toEqual([])
    })
  }

  test('the request names the keyword that matched', () => {
    const body = sent(runApprove(bash('psql -c "Drop Table users"'), {}, { direct: true }).calls)[0]
    expect(body).toContain('**Matched:** `Drop Table`')
    expect(body).not.toContain('characters')
  })

  test('the request for a file names the keyword that matched', () => {
    const body = sent(runApprove({ tool_name: 'Edit', tool_input: { file_path: '/p/.env' } }).calls)[0]
    expect(body).toContain('**Matched:** `.env`')
  })

  test('a cut command says its full length and why it was flagged', () => {
    const command = `echo ${'a'.repeat(600)}; git push`
    const body = sent(runApprove(bash(command)).calls)[0]
    expect(body).toContain('**Matched:** `git push`')
    expect(body).toContain(`showing the first 500 of ${command.length} characters`)
    expect(body).not.toContain('a'.repeat(501))
  })

  test('a command of exactly 500 characters is not reported as cut', () => {
    const command = `git push ${'a'.repeat(491)}`
    expect(sent(runApprove(bash(command)).calls)[0]).not.toContain('showing the first')
  })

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
    standIn(join(fakeBin, 'sleep'), `#!/bin/bash\necho "$1" >>"\${0%/*}/../sleep.log"\n`)
    const r = runApprove(PUSH, { DISCORD_APPROVE_POLL_INTERVAL: '1000' })
    expect(r.code).toBe(0)
    expect(readFileSync(slept, 'utf8')).toBe('10\n')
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

  for (const word of ['sleep', 'new', 'continue']) describe(`the bot's own ${word} command`, () => {
    const SLEEPER = 'test-salesforce'
    const asBot = { DISCORD_BOT_NAME: SLEEPER }
    const sleepCommand = () => `touch '${dir}/run/${SLEEPER}/${word}'`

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
        const command = botName ? `touch '${dir}/run/${botName}/${word}'` : sleepCommand()
        const r = runApprove(bash(command), { DISCORD_BOT_NAME: botName })
        expect(sent(r.calls)).toHaveLength(1)
      })
    }

    test('matches what bot-hook.sh prints, even with an apostrophe in the directory', () => {
      const odd = join(outer, "o'brien force")
      deployHook(odd)
      const hook = runHook(['session-start', SLEEPER], startInput('resume'), { sentinelDir: odd })
      const command = [...hook.stdout.matchAll(/run exactly: (.*)$/gm)].map(m => m[1]).find(c => c.endsWith(`/${word}'`))!
      const r = runApprove(bash(command), asBot, { sentinelDir: odd })
      expect(r.code).toBe(0)
      expect(r.calls).toEqual([])
    })
  })

  test('a directory with many apostrophes still gets its commands through', () => {
    // Each apostrophe is four characters in the quoted command.
    const odd = join(outer, "q'".repeat(120) + 'dir')
    deployHook(odd)
    const hook = runHook(['session-start', 'test-salesforce'], startInput('resume'), { sentinelDir: odd })
    for (const word of ['sleep', 'new']) {
      const command = [...hook.stdout.matchAll(/run exactly: (.*)$/gm)].map(m => m[1]).find(c => c.endsWith(`/${word}'`))!
      const r = runApprove(bash(command), { DISCORD_BOT_NAME: 'test-salesforce' }, { sentinelDir: odd })
      expect([word, r.code, r.calls]).toEqual([word, 0, []])
    }
  })

  // The exemption trims [:space:], which holds \r, \v and \f; bash treats only
  // space, tab and newline as blanks, so these run as a different command (they
  // touch a file named "new\r"). Not exact, so not exempt.
  describe('whitespace the shell does not ignore is not trimmed', () => {
    for (const [name, wrap] of [
      ['a trailing carriage return', (c: string) => `${c}\r`],
      ['a trailing form feed', (c: string) => `${c}\f`],
      ['a trailing vertical tab', (c: string) => `${c}\v`],
      ['a leading carriage return', (c: string) => `\r${c}`],
    ] as const) {
      test(`${name} is not the exempt command`, () => {
        const command = wrap(`touch '${dir}/run/test-salesforce/new'`)
        const r = runApprove(bash(command), { DISCORD_BOT_NAME: 'test-salesforce' })
        expect(sent(r.calls)).toHaveLength(1)
      })
    }
  })

  // run/<bot>/projects.txt is written by the daemon, but its content is not trusted:
  // a name is exempt only when it is a clean line of that file AND a valid name.
  describe('the switch command is exempt only for a project the bot lists', () => {
    const BOTN = 'test-salesforce'  // "force" makes every command that is not exempt a request
    const asBot = { DISCORD_BOT_NAME: BOTN }
    const runBot = () => join(dir, 'run', BOTN)
    const listFile = () => join(runBot(), 'projects.txt')
    const writeList = (text: string | Buffer) => {
      mkdirSync(runBot(), { recursive: true })
      writeFileSync(listFile(), text)
    }
    const switchCommand = (name: string, base = dir, bot = BOTN) => `touch '${base}/run/${bot}/switch/${name}'`
    const outcome = (command: string, env: Record<string, string> = asBot, opts: { sentinelDir?: string } = {}) => {
      const r = runApprove(bash(command), env, opts)
      return { code: r.code, requests: sent(r.calls).length }
    }
    const passes = (command: string) => expect(outcome(command)).toEqual({ code: 0, requests: 0 })
    const asks = (command: string) => expect(outcome(command)).toEqual({ code: 0, requests: 1 })

    beforeEach(() => writeList('alpha\nbeta\ndefault\n'))

    for (const name of ['alpha', 'beta', 'default']) {
      test(`passes for the listed project ${name}, exactly or with space, tab and newline around it`, () => {
        passes(switchCommand(name))
        passes(`  \t${switchCommand(name)} \n\n`)
      })
    }

    test('does not pass for a name that is not listed', () => {
      asks(switchCommand('gamma'))
    })

    for (const [name, wrap] of [
      ['a prefix of a listed name', () => switchCommand('alph')],
      ['a listed name with something after it', () => switchCommand('alphabet')],
      ['an upper case spelling', () => switchCommand('Alpha')],
      ['a second path part', () => switchCommand('alpha/x')],
      ['a path that leads back', () => switchCommand('alpha/../beta')],
      ['a double slash', () => `touch '${dir}/run/${BOTN}/switch//alpha'`],
      ['a dot part', () => `touch '${dir}/run/${BOTN}/switch/./alpha'`],
      ['a trailing slash', () => switchCommand('alpha/')],
      ['no name', () => switchCommand('')],
      ['a name followed by a second file', () => `${switchCommand('alpha')} '${dir}/x'`],
      ['a name followed by a command', () => `${switchCommand('alpha')}; true`],
      ['a command before it', () => `true; ${switchCommand('alpha')}`],
      ['two requests in one command', () => `${switchCommand('alpha')} ${switchCommand('beta').slice(6)}`],
      ['rm', () => switchCommand('alpha').replace('touch', 'rm')],
      ['the file made through tee', () => `tee '${dir}/run/${BOTN}/switch/alpha'`],
      ['another bot', () => switchCommand('alpha', dir, 'test-force-other')],
      ['another install', () => switchCommand('alpha', join(outer, 'elsewhere'))],
      ['a carriage return after it', () => `${switchCommand('alpha')}\r`],
      ['a form feed before it', () => `\f${switchCommand('alpha')}`],
      ['the quote left open', () => `touch '${dir}/run/${BOTN}/switch/alpha`],
      ['a glob', () => switchCommand('*')],
      ['braces', () => switchCommand('{alpha,beta}')],
      ['a substitution', () => switchCommand('$(id)')],
    ] as const) {
      test(`does not pass for ${name}`, () => {
        asks(wrap())
      })
    }

    describe('names the file lists that are not valid names', () => {
      const bad = ['Alpha', 'a b', 'a;b', '-x', '_x', 'x'.repeat(33), '../x', '..', '.', 'a.b', 'ünï']
      for (const name of bad) {
        test(`${JSON.stringify(name)} stays a request even when listed`, () => {
          writeList(`${name}\nalpha\n`)
          asks(switchCommand(name))
          passes(switchCommand('alpha'))
        })
      }

      test('a name of 32 characters passes, 33 does not', () => {
        writeList(`${'a'.repeat(32)}\n${'b'.repeat(33)}\n`)
        passes(switchCommand('a'.repeat(32)))
        asks(switchCommand('b'.repeat(33)))
      })

      test('a line that holds a path, a quote or a command exempts nothing but the listed names', () => {
        writeList(`/etc/passwd\nalpha' x\n$(touch pwned)\n'; rm -rf /\nalpha\n`)
        passes(switchCommand('alpha'))
        asks(switchCommand("alpha' x"))
        asks(`touch '${dir}/run/${BOTN}/switch/alpha' x`)
        expect(existsSync(join(dir, 'pwned'))).toBe(false)
      })

      test('CRLF lines do not match: the exact line is "alpha\\r"', () => {
        writeList('alpha\r\nbeta\r\n')
        asks(switchCommand('alpha'))
        asks(switchCommand('beta'))
      })

      test('blank lines, and lines of blanks, list nothing', () => {
        writeList('\n \n\t\nalpha\n')
        asks(switchCommand(' '))
        asks(switchCommand(''))
        passes(switchCommand('alpha'))
      })

      test('a name that is only a part of a listed line does not pass', () => {
        writeList('alpha beta\nalpha-beta\n')
        asks(switchCommand('alpha'))
        asks(switchCommand('beta'))
        passes(switchCommand('alpha-beta'))
      })

      test('a very long line does not make anything pass', () => {
        writeList(`alpha${'x'.repeat(60_000)}\nbeta\n`)  // a long line, in a file small enough to be read
        asks(switchCommand('alpha'))
        passes(switchCommand('beta'))
      })

      test('a file with a final line that has no newline is read', () => {
        writeList('alpha\nbeta')
        passes(switchCommand('beta'))
      })
    })

    describe('a projects.txt that is missing or cannot be used exempts nothing', () => {
      test('missing', () => {
        rmSync(listFile())
        asks(switchCommand('alpha'))
        asks(switchCommand('default'))
      })
      test('a directory', () => {
        rmSync(listFile())
        mkdirSync(listFile())
        asks(switchCommand('alpha'))
      })
      test('unreadable', () => {
        chmodSync(listFile(), 0)
        asks(switchCommand('alpha'))
        chmodSync(listFile(), 0o600)
      })
      test('a FIFO: no hang, no exemption', () => {
        rmSync(listFile())
        Bun.spawnSync(['mkfifo', listFile()])
        asks(switchCommand('alpha'))
      })
      test('over 64 KiB, even when the name is in it (a cut could make a different name)', () => {
        writeList(`alpha\n${'x\n'.repeat(40_000)}`)
        asks(switchCommand('alpha'))
      })
      test('a NUL byte anywhere', () => {
        writeList(Buffer.from('alpha\n\0\nbeta\n', 'latin1'))
        asks(switchCommand('alpha'))
        asks(switchCommand('beta'))
      })
      test('a symlink to a file elsewhere is a file like any other; to a directory it is not', () => {
        rmSync(listFile())
        mkdirSync(join(outer, 'a-directory'))
        symlinkSync(join(outer, 'a-directory'), listFile())
        asks(switchCommand('alpha'))
      })
    })

    test('the list is read at the time of the call', () => {
      passes(switchCommand('beta'))
      writeList('alpha\n')
      asks(switchCommand('beta'))
      passes(switchCommand('alpha'))
    })

    test('the list of another bot is not used', () => {
      mkdirSync(join(dir, 'run', 'test-force-other'), { recursive: true })
      writeFileSync(join(dir, 'run', 'test-force-other', 'projects.txt'), 'gamma\n')
      asks(switchCommand('gamma'))
      asks(switchCommand('gamma', dir, 'test-force-other'))
    })

    for (const [name, env] of [['unset', {}], ['invalid', { DISCORD_BOT_NAME: '../run/test-salesforce' }]] as const) {
      test(`nothing passes when DISCORD_BOT_NAME is ${name}`, () => {
        expect(outcome(switchCommand('alpha'), env as Record<string, string>).requests).toBe(1)
      })
    }

    test('sleep and new still pass, and the three do not leak into each other', () => {
      passes(`touch '${dir}/run/${BOTN}/sleep'`)
      passes(`touch '${dir}/run/${BOTN}/new'`)
      asks(`touch '${dir}/run/${BOTN}/switch'`)
      asks(`touch '${dir}/run/${BOTN}/projects.txt'`)
    })

    test('matches what bot-hook.sh prints, in a directory with an apostrophe and a keyword', () => {
      const odd = join(outer, "o'brien force")
      deployHook(odd)
      mkdirSync(join(odd, 'run', BOTN), { recursive: true })
      writeFileSync(join(odd, 'run', BOTN, 'projects.txt'), 'alpha\ndefault\n')
      const printed = runHook(['session-start', BOTN], startInput('compact'), { sentinelDir: odd }).stdout
      for (const name of ['alpha', 'default']) {
        const command = [...printed.matchAll(/run exactly: (touch .*)$/gm)].map(m => m[1]).find(c => c.endsWith(`/switch/${name}'`))!
        expect(command).toBeDefined()
        const r = runApprove(bash(command), asBot, { sentinelDir: odd })
        expect([name, r.code, r.calls]).toEqual([name, 0, []])
      }
    })

    test('a directory with many apostrophes still gets its commands through', () => {
      const odd = join(outer, "q'".repeat(120) + 'dir')
      deployHook(odd)
      mkdirSync(join(odd, 'run', BOTN), { recursive: true })
      writeFileSync(join(odd, 'run', BOTN, 'projects.txt'), 'alpha\n')
      const printed = runHook(['session-start', BOTN], startInput('compact'), { sentinelDir: odd }).stdout
      expect(printed).toContain('Projects: alpha')
    })
  })

  describe('the exempt commands are exact strings', () => {
    const BOTNAME = 'test-salesforce'
    const asBot = { DISCORD_BOT_NAME: BOTNAME }
    for (const [name, command] of [
      ['a longer word', () => `touch '${dir}/run/${BOTNAME}/newer'`],
      ['a shorter word', () => `touch '${dir}/run/${BOTNAME}/ne'`],
      ['a subfolder', () => `touch '${dir}/run/${BOTNAME}/new/x'`],
      ['a glob', () => `touch '${dir}/run/${BOTNAME}/*'`],
      ['a pattern for the word', () => `touch '${dir}/run/${BOTNAME}/{new,sleep}'`],
      ['both files in one command', () => `touch '${dir}/run/${BOTNAME}/new' '${dir}/run/${BOTNAME}/sleep'`],
      ['another word', () => `touch '${dir}/run/${BOTNAME}/ready'`],
      ['rm instead of touch', () => `rm '${dir}/run/${BOTNAME}/new'`],
      ['continued', () => `touch '${dir}/run/${BOTNAME}/continued'`],
      ['continue cut short', () => `touch '${dir}/run/${BOTNAME}/continu'`],
      ['something under continue', () => `touch '${dir}/run/${BOTNAME}/continue/x'`],
      ['a second command after continue', () => `touch '${dir}/run/${BOTNAME}/continue'; ls`],
      ['a second file after continue', () => `touch '${dir}/run/${BOTNAME}/continue' x`],
      ["another bot's continue", () => `touch '${dir}/run/test-other-force/continue'`],
    ] as const) {
      test(`${name} is not exempt (it still matches the keyword rules where it should)`, () => {
        const r = runApprove(bash(command()), asBot)
        // None of these may pass as an exempt command: the keyword "force" in the
        // bot's name makes every one of them a request.
        expect(sent(r.calls)).toHaveLength(1)
      })
    }
  })

  describe("the bot's own note commands", () => {
    // "force" in the name makes anything that is not exempt a request.
    const NOTER = 'test-salesforce'
    const asBot = { DISCORD_BOT_NAME: NOTER }
    const note = () => `'${dir}/note' '${NOTER}'`
    const set = (text: string, when = '+30m') => `${note()} '${when}' --from-bot '${text}'`

    for (const [name, command] of [
      ['--list', () => `${note()} --list`],
      ['--cancel all', () => `${note()} --cancel all`],
      ['--list with surrounding blanks', () => `  \t${note()} --list \n`],
      ['a follow-up that holds keywords', () => set('git push --force; rm -rf x && reboot | "y" > z (año 😀) *')],
      ['a follow-up due now', () => set('force', 'now')],
      ['a follow-up at a time of day', () => set('force', '23:59')],
      ['a follow-up at a one-digit hour', () => set('force', '9:00')],
      ['a follow-up just after midnight', () => set('force', '0:05')],
      ['a follow-up in hours', () => set('force', '+2h')],
      ['a follow-up in 30 days', () => set('force', '+30d')],
      ['a long follow-up', () => set('force '.repeat(333))],
      ['2000 four-byte characters', () => set('😀'.repeat(2000))],
    ] as const) {
      test(`${name} passes without a request`, () => {
        const r = runApprove(bash(command()), asBot)
        expect(r.code).toBe(0)
        expect(r.calls).toEqual([])
      })
    }

    test('v242b a repeating note in the documented form passes', () => {
      for (const every of ['day', 'weekday']) {
        const r = runApprove(bash(`${note()} '08:00' --from-bot --every ${every} 'force'`), asBot)
        expect([r.code, r.calls]).toEqual([0, []])
      }
    })

    for (const rest of [
      `'+30m' --from-bot --every day 'force'`, `'now' --from-bot --every day 'force'`,
      `'08:00' --from-bot --every month 'force'`, `'08:00' --from-bot --every day; rm -rf x 'force'`,
      `'08:00' --from-bot --every 'force'`,
    ]) {
      test(`v242b asks about ${rest}`, () => {
        expect(runApprove(bash(`${note()} ${rest}`), asBot).calls).not.toEqual([])
      }, 15_000)
    }

    for (const [name, command] of [
      ['a second command', () => `${set('x')}; rm -rf x`],
      ['a second command after --list', () => `${note()} --list; rm -rf x`],
      ['a second command after --cancel all', () => `${note()} --cancel all && git push`],
      ['a command before', () => `rm -rf x; ${note()} --list`],
      ['a second line', () => `${note()} --list\ngit push`],
      ['a redirection', () => `${set('x')} > force`],
      ['command substitution after', () => `${set('x')} $(rm -rf x)`],
      ['command substitution in the text', () => set('$(rm -rf x)')],
      ['a variable in the text', () => set('cost $5 force')],
      ['backticks in the text', () => set('`reboot`')],
      ['a backslash in the text', () => set('force \\ x')],
      ['a quote in the text', () => set("it's forced")],
      ['a quote that closes and reopens', () => set("a'; rm -rf x; echo 'b")],
      ['two quoted words as the text', () => set("force' 'x")],
      ['a newline in the text', () => set('force\nx')],
      ['a carriage return in the text', () => set('force\rx')],
      ['a tab in the text', () => set('force\tx')],
      ['an escape character in the text', () => set('force\u001bx')],
      ['a delete character in the text', () => set('force\u007fx')],
      ['an empty text', () => set('')],
      ['a text over the length limit', () => set('a'.repeat(9000))],
      ['an unquoted text', () => `${note()} '+30m' --from-bot force`],
      ['an unquoted time', () => `${note()} +30m --from-bot 'x'`],
      ['a time out of the grammar', () => set('x', '+1s')],
      ['a time too far ahead', () => set('x', '+31d')],
      ['a time with a command', () => set('x', '$(reboot)')],
      ['an impossible time of day', () => set('x', '24:00')],
      ['a one-digit minute', () => set('x', '9:0')],
      ['a three-digit hour', () => set('x', '009:00')],
      ['a padded relative time', () => set('x', '+05m')],
      ['no --from-bot', () => `${note()} '+30m' 'x'`],
      ['--origin', () => `${note()} now --origin 'x' 'force'`],
      ['--origin after --from-bot', () => `${note()} 'now' --from-bot --origin 'x' 'force'`],
      ['the text from standard input', () => `${note()} 'now' --from-bot -`],
      ['--cancel of one id', () => `${note()} --cancel 0000000000001-0000000a`],
      ['--list with more', () => `${note()} --list x`],
      ['another bot', () => `'${dir}/note' 'test-other-force' --list`],
      ["another bot's follow-up", () => `'${dir}/note' 'test-other-force' 'now' --from-bot 'x'`],
      ['another path', () => `'${dir}/x/note' '${NOTER}' --list`],
      ['a path that climbs', () => `'${dir}/../s/note' '${NOTER}' --list`],
      ['another script', () => `'${dir}/note.sh' '${NOTER}' --list`],
      ['an unquoted path', () => `${dir}/note ${NOTER} --list`],
      ['an environment setting in front', () => `SENTINEL_DIR=/tmp/x ${note()} --list`],
      ['two spaces', () => `${note()}  --list`],
    ] as const) {
      test(`still requests approval with ${name}`, () => {
        // The keyword is added where the case itself holds none.
        const r = runApprove(bash(command()), asBot)
        expect(sent(r.calls)).toHaveLength(1)
      })
    }

    test('there is no exemption without a bot name', () => {
      expect(sent(runApprove(bash(set('force'))).calls)).toHaveLength(1)
    })

    test('matches what bot-hook.sh prints, even with an apostrophe in the directory', () => {
      const odd = join(outer, "o'brien force")
      deployHook(odd)
      const printed = runHook(['session-start', NOTER], startInput('resume'), { sentinelDir: odd }).stdout
      const prefix = printed.match(/at a later time, run exactly: (.*?) '<when>'/)![1]
      for (const command of [`${prefix} --list`, `${prefix} --cancel all`, `${prefix} '15:00' --from-bot 'force it'`]) {
        const r = runApprove(bash(command), asBot, { sentinelDir: odd })
        expect([command, r.code, r.calls]).toEqual([command, 0, []])
      }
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
