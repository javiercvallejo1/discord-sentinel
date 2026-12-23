// add-bot.sh and remove-bot.sh.
import { describe, expect, test, beforeEach } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { outer, mode, useSentinelDir, standIn } from './test-helpers.ts'

useSentinelDir()

// ── add-bot.sh and remove-bot.sh ────────────────────────────────────────────

describe('add-bot.sh and remove-bot.sh', () => {
  const TOKEN = 'test-secret-token-value'
  let home: string
  let target: string
  let fakes: string

  beforeEach(() => {
    home = join(outer, 'home')
    target = join(outer, 'install')
    fakes = join(outer, 'bot-fakes')
    for (const d of [home, target, fakes]) mkdirSync(d, { recursive: true })
    writeFileSync(join(target, 'bots.json'), '{"_config":{"owner_id":"1"}}\n', { mode: 0o600 })
    // No real screen session is ever listed or quit by these tests.
    standIn(join(fakes, 'screen'), `#!/bin/bash\necho "$*" >>"\${0%/*}/../screen.log"\n`)
  })

  /** The only way these tests run the two scripts: all four switches set. `direct`: by its shebang. */
  function run(script: 'add-bot' | 'remove-bot', args: string[],
    opts: { stdin?: string; env?: Record<string, string>; direct?: boolean } = {}) {
    const copy = join(outer, `${script}.sh`)
    copyFileSync(join(import.meta.dir, `${script}.sh`), copy)
    chmodSync(copy, 0o755)
    const r = Bun.spawnSync([...(opts.direct ? [] : ['/bin/bash']), copy, ...args], {
      stdin: Buffer.from(opts.stdin ?? ''),
      env: {
        PATH: `${fakes}:${process.env.PATH ?? ''}`,
        HOME: home,
        SENTINEL_DIR: target,
        SENTINEL_SKIP_SERVICE: '1',
        SENTINEL_SKIP_DEPS: '1',
        ...opts.env,
      },
      cwd: outer,
      timeout: 15_000,
    })
    expect(readdirSync(home)).toEqual([])
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }

  const registry = () => JSON.parse(readFileSync(join(target, 'bots.json'), 'utf8'))

  for (const bad of ['../x', 'a b', '-lead', '_config', 'x'.repeat(65), 'test-agent\nx', '']) {
    test(`add-bot rejects the name ${JSON.stringify(bad)}`, () => {
      const r = run('add-bot', [bad, TOKEN])
      expect(r.code).not.toBe(0)
      expect(registry()).toEqual({ _config: { owner_id: '1' } })
    })
  }

  for (const good of ['test-agent', '1test', 'test_' + 'x'.repeat(59)]) {
    test(`add-bot accepts ${good}`, () => {
      const project = join(outer, 'project')
      const r = run('add-bot', [good, TOKEN, project, 'sonnet'], { direct: good === 'test-agent' })
      expect(r.code).toBe(0)
      expect(registry()[good]).toEqual({ token: TOKEN, label: good, project, model: 'sonnet' })
      expect(existsSync(project)).toBe(true)
      expect(mode(join(target, 'bots.json'))).toBe(0o600)
    })
  }

  test('add-bot refuses a name that is already registered', () => {
    run('add-bot', ['test-agent', TOKEN])
    const r = run('add-bot', ['test-agent', 'another-token-value'])
    expect(r.code).not.toBe(0)
    expect(registry()['test-agent'].token).toBe(TOKEN)
  })

  for (const [name, content] of [['missing', null], ['broken', `{"a":{"token":"${TOKEN}",`]] as const) {
    test(`add-bot fails without claiming success when bots.json is ${name}`, () => {
      const file = join(target, 'bots.json')
      if (content === null) rmSync(file)
      else writeFileSync(file, content)
      const r = run('add-bot', ['test-agent', 'another-token-value'])
      expect(r.code).not.toBe(0)
      expect(r.stdout).not.toContain('Added')
      expect(r.stdout + r.stderr).not.toContain(TOKEN)
    })
  }

  /** A jq that records its arguments and then does the real work. */
  const spyJq = () => {
    standIn(join(fakes, 'jq'),
      `#!/bin/bash\nprintf '%s\\n' "$*" >>"\${0%/*}/../jq.args"\nexec '${Bun.which('jq')}' "$@"\n`)
  }
  const jqArgs = () => readFileSync(join(outer, 'jq.args'), 'utf8')
  const tokenFile = (content: string) => {
    const file = join(outer, 'token file')
    writeFileSync(file, content, { mode: 0o600 })
    return file
  }

  for (const [name, content] of [
    ['a plain line', `${TOKEN}\n`], ['no final newline', TOKEN],
    ['surrounding whitespace', `  \t${TOKEN} \r\nsecond line\n`],
  ]) {
    test(`add-bot --token-file reads ${name}, then deletes the file`, () => {
      spyJq()
      const file = tokenFile(content)
      const project = join(outer, 'project')
      const r = run('add-bot', ['test-agent', '--token-file', file, project, 'sonnet'])
      expect(r.code).toBe(0)
      expect(registry()['test-agent']).toEqual({ token: TOKEN, label: 'test-agent', project, model: 'sonnet' })
      expect(existsSync(file)).toBe(false)
      expect(jqArgs()).not.toContain(TOKEN)
      expect(r.stdout + r.stderr).not.toContain(TOKEN)
      expect(r.stdout + r.stderr).not.toContain('process list')
      expect(mode(join(target, 'bots.json'))).toBe(0o600)
    })
  }

  test('add-bot - reads the token from stdin', () => {
    spyJq()
    const r = run('add-bot', ['test-agent', '-', '', 'opus'], { stdin: `  ${TOKEN}  \n` })
    expect(r.code).toBe(0)
    expect(registry()['test-agent']).toEqual({ token: TOKEN, label: 'test-agent', model: 'opus' })
    expect(jqArgs()).not.toContain(TOKEN)
    expect(r.stdout + r.stderr).not.toContain('process list')
  })

  test('the positional token still works, with one note and nothing on jq\'s command line', () => {
    spyJq()
    const r = run('add-bot', ['test-agent', TOKEN])
    expect(r.code).toBe(0)
    expect(registry()['test-agent'].token).toBe(TOKEN)
    const notes = (r.stdout + r.stderr).split('\n').filter(l => l.includes('process list'))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('--token-file')
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
    expect(jqArgs()).not.toContain(TOKEN)
  })

  for (const [name, args, stdin] of [
    ['an empty file', () => ['--token-file', tokenFile('')], ''],
    ['a blank first line', () => ['--token-file', tokenFile(`  \n${TOKEN}\n`)], ''],
    ['a missing file', () => ['--token-file', join(outer, 'nope')], ''],
    ['no file name', () => ['--token-file'], ''],
    ['empty stdin', () => ['-'], ''],
    ['an empty argument', () => [''], ''],
    ['an unknown option', () => ['--tokenfile', 'x'], ''],
  ] as const) {
    test(`add-bot refuses ${name}`, () => {
      const r = run('add-bot', ['test-agent', ...args()], { stdin })
      expect(r.code).not.toBe(0)
      expect(registry()).toEqual({ _config: { owner_id: '1' } })
    })
  }

  test('add-bot keeps the token file when the name is refused', () => {
    const file = tokenFile(TOKEN)
    expect(run('add-bot', ['../x', '--token-file', file]).code).not.toBe(0)
    expect(existsSync(file)).toBe(true)
  })

  test('a relative SENTINEL_DIR is made absolute', () => {
    const r = run('add-bot', ['test-agent', '-'], { stdin: TOKEN, env: { SENTINEL_DIR: 'install' } })
    expect(r.code).toBe(0)
    expect(registry()['test-agent'].token).toBe(TOKEN)
  })

  const seed = () => {
    for (const bot of ['test-agent', 'test-agent-2']) {
      run('add-bot', [bot, TOKEN])
      mkdirSync(join(target, 'run', bot), { recursive: true })
      writeFileSync(join(target, 'run', bot, 'session.json'), '{}')
      mkdirSync(join(target, 'locks'), { recursive: true })
      writeFileSync(join(target, 'locks', `${bot}.lock`), '2147483000\n')
      mkdirSync(join(target, 'personalities'), { recursive: true })
      writeFileSync(join(target, 'personalities', `${bot}.md`), 'me\n')
    }
  }

  test('remove-bot removes the entry, run state and lock, and keeps the personality', () => {
    seed()
    const r = run('remove-bot', ['test-agent'], { direct: true })
    expect(r.code).toBe(0)
    expect(Object.keys(registry())).toEqual(['_config', 'test-agent-2'])
    expect(existsSync(join(target, 'run', 'test-agent'))).toBe(false)
    expect(existsSync(join(target, 'locks', 'test-agent.lock'))).toBe(false)
    expect(existsSync(join(target, 'personalities', 'test-agent.md'))).toBe(true)
    expect(existsSync(join(target, 'run', 'test-agent-2', 'session.json'))).toBe(true)
    expect(existsSync(join(target, 'locks', 'test-agent-2.lock'))).toBe(true)
    expect(mode(join(target, 'bots.json'))).toBe(0o600)
  })

  test('remove-bot cleans run state of a bot that has no lock', () => {
    seed()
    rmSync(join(target, 'locks', 'test-agent.lock'))
    expect(run('remove-bot', ['test-agent']).code).toBe(0)
    expect(existsSync(join(target, 'run', 'test-agent'))).toBe(false)
  })

  for (const name of ['_config', 'test-missing', '../x']) {
    test(`remove-bot refuses ${name}`, () => {
      seed()
      const before = readFileSync(join(target, 'bots.json'), 'utf8')
      expect(run('remove-bot', [name]).code).not.toBe(0)
      expect(readFileSync(join(target, 'bots.json'), 'utf8')).toBe(before)
    })
  }

  test('remove-bot of an old entry with an invalid name touches no files', () => {
    seed()
    writeFileSync(join(target, 'bots.json'),
      JSON.stringify({ _config: {}, '..': { token: TOKEN }, 'test-agent': { token: TOKEN } }))
    writeFileSync(join(target, 'keep'), 'k')
    expect(run('remove-bot', ['..']).code).toBe(0)
    expect(Object.keys(registry())).toEqual(['_config', 'test-agent'])
    expect(existsSync(join(target, 'keep'))).toBe(true)
    expect(existsSync(join(target, 'run', 'test-agent', 'session.json'))).toBe(true)
  })
})
