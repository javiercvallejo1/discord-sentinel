// The Windows stand-in for screen: its listing, and a real host on Windows.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { matchScreenSessions } from '../src/screen.ts'
import { listing, markAlive, runScreen, sessionIds } from '../src/winscreen.ts'

const root = mkdtempSync(join(tmpdir(), 'winscreen-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

// The listing tests pass this process off as a host.
beforeAll(markAlive)

describe('listing', () => {
  test('reads like screen -ls with no session', () => {
    const dir = join(root, 'empty')
    expect(listing(dir)).toMatch(/^No Sockets found in /)
  })

  test('lists a live host and drops a dead one', () => {
    const dir = join(root, 'list')
    mkdirSync(join(dir, `${process.pid}.claude-test-a`, 'in'), { recursive: true })
    mkdirSync(join(dir, '999999.claude-test-dead', 'in'), { recursive: true })
    const text = listing(dir)
    expect(matchScreenSessions(text, 'claude-test-a')).toEqual([`${process.pid}.claude-test-a`])
    expect(text).toMatch(/\(Detached\)/)
    expect(text).toMatch(/1 Socket in /)
    expect(existsSync(join(dir, '999999.claude-test-dead'))).toBe(false)
  })

  test('a recent local key makes it attached', () => {
    const dir = join(root, 'attached')
    const id = `${process.pid}.claude-test-b`
    mkdirSync(join(dir, id, 'in'), { recursive: true })
    writeFileSync(join(dir, id, 'attached'), '')
    expect(sessionIds(dir)).toEqual([{ id, attached: true }])
  })

  test('typing into a missing session fails as screen does', () => {
    expect(() => runScreen(join(root, 'none'), 'unused', ['-S', '1.claude-test-x', '-p', '0', '-X', 'stuff', 'hi'])).toThrow(/No screen session/)
  })
})

describe('the launch spec', () => {
  const options = {
    botName: 'test-agent',
    config: { token: 'tok', label: 'Agent', model: 'opus', approval_channel: '42' } as any,
    project: '/home/u/proj',
    channelDir: '/home/u/.claude/channels/discord-test-agent',
    claudeBin: '/bin/claude',
    ownerId: '7',
    lockPath: '/tmp/test-agent.lock',
    resume: { kind: 'pinned', sessionId: 'abc' } as const,
    settingsPath: '/run/settings.json',
    wake: true,
  }

  test('runs what the wrapper runs, as arguments', () => {
    const { buildSpawnWrapper, buildSpawnSpec } = require('../src/claude/launch.ts')
    const spec = buildSpawnSpec(options)
    const line = buildSpawnWrapper(options).split('\n').find((l: string) => l.startsWith('exec '))!
    // The wrapper's exec line is the spec's argv, each value quoted.
    const quoted = spec.argv.map((a: string, i: number) => i === 0 || (a.startsWith('-') || a.startsWith('plugin:')) ? (i === 0 ? `'${a}'` : a) : `'${a}'`)
    expect(line).toBe(`exec ${quoted.join(' ')}`)
    expect(spec.argv).toContain('--resume')
    expect(spec.cwd).toBe('/home/u/proj')
    expect(spec.createCwd).toBe(true)
    expect(spec.lock).toBe('/tmp/test-agent.lock')
  })

  test('passes the token and the approval settings in the environment', () => {
    const { buildSpawnSpec } = require('../src/claude/launch.ts')
    const spec = buildSpawnSpec(options)
    expect(spec.env).toEqual({
      DISCORD_BOT_TOKEN: 'tok',
      DISCORD_BOT_NAME: 'test-agent',
      DISCORD_STATE_DIR: '/home/u/.claude/channels/discord-test-agent',
      CLAUDE_PROJECT_DIR: '/home/u/proj',
      DISCORD_APPROVE_BOT_TOKEN: 'tok',
      DISCORD_APPROVE_CHANNEL_ID: '42',
      DISCORD_APPROVE_USER_ID: '7',
    })
    expect(spec.unset).toContain('CLAUDECODE')
    expect(spec.argv.join(' ')).not.toContain('tok')
  })
})

const onWindows = process.platform === 'win32'

describe.if(onWindows)('a host on Windows', () => {
  const host = join(import.meta.dir, '..', 'src', 'winhost.ts')
  const dir = join(root, 'screens')
  const name = `claude-test-${process.pid}`
  const lock = join(root, 'host.lock')
  const until = async (check: () => boolean, ms = 15000) => {
    for (let waited = 0; waited < ms && !check(); waited += 100) await Bun.sleep(100)
    return check()
  }
  const idNow = () => sessionIds(dir).map(s => s.id).find(id => id.endsWith(`.${name}`))

  // After a restart of the computer, the number of a host or service that is gone
  // may belong to any other program.
  const reused = () => Bun.spawn(['cmd.exe', '/q', '/k'], { stdin: 'pipe', stdout: 'ignore' } as any)

  test("another program with a dead host's pid is not a session, and quit leaves it alone", () => {
    const other = reused()
    try {
      const folder = join(dir, `${other.pid}.${name}`)
      mkdirSync(join(folder, 'in'), { recursive: true })
      runScreen(dir, host, ['-S', `${other.pid}.${name}`, '-X', 'quit'])
      Bun.sleepSync(500)
      expect(() => process.kill(other.pid, 0)).not.toThrow()
      mkdirSync(join(folder, 'in'), { recursive: true })
      expect(idNow()).toBeUndefined()
      expect(existsSync(folder)).toBe(false)
    } finally {
      ;(other as any).kill()
    }
  })

  test("another program with the service's old pid does not pass for it, and stopping leaves it alone", () => {
    const other = reused()
    try {
      const home = join(root, 'service')
      const run = (mode: string) => Bun.spawnSync([process.execPath, host, mode], { env: { ...process.env, SENTINEL_DIR: home } } as any)
      mkdirSync(join(home, 'locks'), { recursive: true })
      for (const f of ['service.pid', 'daemon.pid']) writeFileSync(join(home, 'locks', f), `${other.pid}\n`)
      expect(run('service-status').exitCode).toBe(1)
      run('service-stop')
      Bun.sleepSync(500)
      expect(() => process.kill(other.pid, 0)).not.toThrow()
    } finally {
      ;(other as any).kill()
    }
  })

  test('starts, is typed into, shows its screen and quits', async () => {
    process.env.SENTINEL_HOST_HIDDEN = '1'
    const spec = join(root, 'spec.json')
    writeFileSync(spec, JSON.stringify({
      argv: ['cmd.exe', '/q', '/k', 'prompt $G'],
      cwd: root, createCwd: false, env: { WINSCREEN_TEST: 'marker-env' }, unset: [], lock,
    }))
    runScreen(dir, host, ['-dmS', name, spec])

    expect(await until(() => !!idNow() && existsSync(lock))).toBe(true)
    const id = idNow()!
    expect(Number(readFileSync(lock, 'utf8'))).toBeGreaterThan(0)

    runScreen(dir, host, ['-S', id, '-p', '0', '-X', 'stuff', 'echo %WINSCREEN_TEST%\r'])
    const capture = join(root, 'capture.txt')
    let text = ''
    await until(() => {
      writeFileSync(capture, '')
      runScreen(dir, host, ['-S', id, '-p', '0', '-X', 'hardcopy', capture])
      Bun.sleepSync(200)
      text = readFileSync(capture, 'utf8')
      return /^marker-env\s*$/m.test(text)
    })
    expect(text).toMatch(/^marker-env\s*$/m)

    runScreen(dir, host, ['-S', id, '-X', 'quit'])
    expect(await until(() => !idNow())).toBe(true)
  }, 40000)
})
