// Spawning real sessions in screen.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildBotSettings,
  buildWakeFile,
  buildNotesWakeFile,
  NOTE_WAKE_PROMPT,
  readNotes,
  projectSessionsDir,
  quitScreen,
  resetConversation,
  runDirFor,
  spawnSession,
  WAKE_PROMPT,
} from './sentinel.ts'
import {
  noteOf,
  putNote,
  UUID,
  hasScreen,
  listed,
  mode,
  logsSince,
  waitForFile,
  recordedArgs,
  recordAndStay,
  quitAndKill,
} from './test-helpers.ts'

// Screen names are machine-wide: a second test run must not quit this one's sessions.
const WAKE_BOT = `test-wake-${process.pid}`
const LADDER_BOT = `test-ladder-${process.pid}`

// These write run/<bot>/ into the sentinel directory, so never into a real one.
describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('spawnSession', () => {
  let dir: string
  let project: string
  let pid: number | null
  const run = () => runDirFor(WAKE_BOT)
  const config = (extra = {}) => ({ token: 't', label: 'Test Wake', project, ...extra })
  const wake = (content: string) => ({ chatId: '1', messageId: '2', author: 'owner', content, attachmentCount: 0 })
  const logged = () => {
    const logs = join(process.env.SENTINEL_DIR!, 'logs')
    return readdirSync(logs).map(f => readFileSync(join(logs, f), 'utf8')).join('')
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-spawn-'))
    project = join(dir, 'project')
    pid = null
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
  })
  afterEach(() => {
    quitAndKill(`claude-${WAKE_BOT}`, pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(run(), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  // Review Focus 1 — wake text arrives verbatim and executes nothing
  test('hands the waking DM to claude byte for byte, without executing any of it', async () => {
    const marker = join(dir, 'marker')
    const content = 'run `$(touch ' + marker + ')` "now" \'please\'\nsecond line; $HOME'
    const launched = await spawnSession(WAKE_BOT, config(), wake(content))
    pid = launched?.pid ?? null
    expect(launched?.resume).toBe('fresh')
    const args = await recordedArgs(dir)
    expect(args.at(-1)).toBe(WAKE_PROMPT)
    expect(args.at(-2)).toBe('--')
    expect(args.join()).not.toContain('second line')
    expect(readFileSync(join(run(), 'wake.txt'), 'utf8')).toBe(buildWakeFile(wake(content)))
    expect(args).toContain(join(run(), 'settings.json'))
    expect(existsSync(marker)).toBe(false)
    expect(mode(join(run(), 'wake.txt'))).toBe(0o600)
    expect(logged()).toContain(`[${WAKE_BOT}] Launch: `)
    expect(logged()).not.toContain('second line')
  }, 20000)

  test('prepares a private run directory and clears what the last session left', async () => {
    mkdirSync(run(), { recursive: true })
    chmodSync(run(), 0o755)
    for (const name of ['sleep', 'failure.json', 'stopped-at', 'turn-ended', 'ready', 'wake.txt', 'command.json', 'prompted', 'note.txt', 'note.taken', 'goal.json', 'goal.taken']) writeFileSync(join(run(), name), 'old')
    writeFileSync(join(run(), 'settings.json'), 'old', { mode: 0o644 })
    pid = (await spawnSession(WAKE_BOT, config({ approval_channel: '99' })))?.pid ?? null
    expect(pid).not.toBeNull()
    const args = await recordedArgs(dir)
    expect(args).not.toContain('--')
    for (const name of ['sleep', 'failure.json', 'stopped-at', 'turn-ended', 'ready', 'wake.txt', 'command.json', 'prompted', 'note.txt', 'note.taken', 'goal.json', 'goal.taken']) expect(existsSync(join(run(), name))).toBe(false)
    expect(mode(run())).toBe(0o700)
    expect(mode(join(run(), 'settings.json'))).toBe(0o600)
    expect(JSON.parse(readFileSync(join(run(), 'settings.json'), 'utf8')))
      .toEqual(buildBotSettings({ sentinelDir: process.env.SENTINEL_DIR!, botName: WAKE_BOT, approval: true }))
  }, 20000)

  describe('what the pin on disk allows', () => {
    const transcript = () => join(dir, `${UUID}.jsonl`)
    const pinWith = (extra: object) => {
      writeFileSync(transcript(), '{}\n')
      mkdirSync(run(), { recursive: true })
      writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript(), source: 'startup', ...extra }))
    }
    const launch = async () => {
      const launched = await spawnSession(WAKE_BOT, config())
      pid = launched?.pid ?? null
      return launched
    }

    test('starts fresh after a reset, and says so', async () => {
      pinWith({})
      resetConversation(WAKE_BOT)
      expect((await launch())?.resume).toBe('fresh')
      const args = await recordedArgs(dir)
      expect(args).not.toContain('--resume')
      expect(args).not.toContain('--continue')
      expect(logged()).toContain(`[${WAKE_BOT}] Launch: fresh (new conversation requested)`)
    }, 20000)

    test('starts fresh for a conversation that ran in another folder, and says so', async () => {
      pinWith({ cwd: join(dir, 'elsewhere') })
      expect((await launch())?.resume).toBe('fresh')
      expect(logged()).toContain(`[${WAKE_BOT}] Launch: fresh (saved conversation belongs to another folder)`)
    }, 20000)

    describe('new_conversation_after_hours', () => {
      const ago = (hours: number) => {
        const at = new Date(Date.now() - hours * 3_600_000)
        utimesSync(transcript(), at, at)
      }
      const launchWith = async (hours: unknown) => {
        const launched = await spawnSession(WAKE_BOT, config({ new_conversation_after_hours: hours }))
        pid = launched?.pid ?? null
        return launched
      }
      const previous = () => join(run(), 'session.json.previous')

      test('starts a new conversation when the saved one is older, keeping the old one', async () => {
        pinWith({})
        ago(3)
        const pinned = readFileSync(join(run(), 'session.json'), 'utf8')
        expect((await launchWith(2))?.resume).toBe('fresh')
        const args = await recordedArgs(dir)
        expect(args).not.toContain('--resume')
        expect(args).not.toContain('--continue')
        expect(logged()).toContain(`[${WAKE_BOT}] Launch: fresh (conversation older than 2 h)`)
        expect(readFileSync(previous(), 'utf8')).toBe(pinned)
      }, 20000)

      test('resumes a conversation that is within the limit, and ignores a limit that makes no sense', async () => {
        pinWith({})
        ago(1)
        expect((await launchWith(2))?.resume).toBe('pinned')
        for (const nonsense of [0, -5, 'x', null, undefined]) {
          quitScreen(`claude-${WAKE_BOT}`)
          ago(500)
          expect((await launchWith(nonsense))?.resume).toBe('pinned')
        }
        expect(existsSync(previous())).toBe(false)
      }, 60000)

      test('never expires a conversation chosen with /continue', async () => {
        pinWith({ source: 'continue' })
        ago(500)
        const logs = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
        logs.mark()
        expect((await launchWith(2))?.resume).toBe('pinned')
        expect(logs.read()).toContain(`[${WAKE_BOT}] Launch: pinned ${UUID.slice(0, 8)}`)
        expect(existsSync(previous())).toBe(false)
      }, 20000)

      test('gives another reason precedence, and resets nothing for it', async () => {
        pinWith({ cwd: join(dir, 'elsewhere') })
        ago(3)
        expect((await launchWith(2))?.resume).toBe('fresh')
        expect(logged()).toContain(`[${WAKE_BOT}] Launch: fresh (saved conversation belongs to another folder)`)
        expect(existsSync(previous())).toBe(false)
      }, 20000)
    })

    test('resumes a conversation of the same folder, or one that records no folder', async () => {
      mkdirSync(project, { recursive: true })
      pinWith({ cwd: project })
      expect((await launch())?.resume).toBe('pinned')
      quitScreen(`claude-${WAKE_BOT}`)
      rmSync(join(dir, 'done'), { force: true })
      pinWith({})
      expect((await launch())?.resume).toBe('pinned')
    }, 40000)
  })

  describe('plugins', () => {
    const installedFile = () => join(dir, 'installed_plugins.json')
    const settingsOnDisk = () => JSON.parse(readFileSync(join(run(), 'settings.json'), 'utf8'))
    const launch = async (extra: object, installedPluginsPath = installedFile()) => {
      const launched = await spawnSession(WAKE_BOT, config(extra), undefined, { installedPluginsPath })
      pid = launched?.pid ?? null
      expect(launched).not.toBeNull()
    }
    beforeEach(() => {
      writeFileSync(installedFile(), JSON.stringify({ version: 2, plugins: {
        'discord@claude-plugins-official': [], 'remember@claude-plugins-official': [], 'tools@market': [],
      } }))
    })

    test('disables the plugins a bot does not keep, and says which entries match nothing', async () => {
      await launch({ plugins: ['remember', 'ghost'] })
      expect(settingsOnDisk().enabledPlugins).toEqual({ 'tools@market': false })
      expect(logged()).toContain(`[${WAKE_BOT}] plugins: "ghost" is not installed`)
    }, 20000)

    test('says once per launch that an invalid list limits nothing', async () => {
      await launch({ plugins: ['tools', 7] })
      expect(settingsOnDisk()).not.toHaveProperty('enabledPlugins')
      expect(logged()).toContain(`[${WAKE_BOT}] plugins: must be a list of names — not limiting plugins`)
    }, 20000)

    test('writes an entry into the log as JSON, so it cannot break the line', async () => {
      await launch({ plugins: ['ghost "one"\nnext'] })
      expect(logged()).toContain(`[${WAKE_BOT}] plugins: "ghost \\"one\\"\\nnext" is not installed`)
    }, 20000)

    test('leaves plugins alone for a bot with no list, and when installed_plugins.json cannot be read', async () => {
      await launch({})
      expect(settingsOnDisk()).not.toHaveProperty('enabledPlugins')
      await launch({ plugins: [] }, join(dir, 'missing.json'))
      expect(settingsOnDisk()).not.toHaveProperty('enabledPlugins')
      expect(logged()).toContain(`[${WAKE_BOT}] plugins: installed_plugins.json cannot be read — not limiting plugins`)
    }, 40000)
  })

  test('resumes the pinned conversation and keeps the pin', async () => {
    const transcript = join(dir, `${UUID}.jsonl`)
    writeFileSync(transcript, '{}\n')
    mkdirSync(run(), { recursive: true })
    const pin = JSON.stringify({ session_id: UUID, transcript_path: transcript, source: 'startup' })
    writeFileSync(join(run(), 'session.json'), pin)
    const launched = await spawnSession(WAKE_BOT, config())
    pid = launched?.pid ?? null
    expect(launched?.resume).toBe('pinned')
    const args = await recordedArgs(dir)
    expect(args.slice(args.indexOf('--resume'))).toEqual(['--resume', UUID])
    expect(readFileSync(join(run(), 'session.json'), 'utf8')).toBe(pin)
    expect(logged()).toContain(`[${WAKE_BOT}] Launch: pinned 0d0dc3f5 · permission bypass`)
  }, 20000)
})

// A pinned launch that dies. It runs in its own process with HOME in a temp
// directory (homedir() cannot be redirected once a process is running), so that
// the project can have another conversation that --continue would pick.
describe.skipIf(!hasScreen)('spawnSession after a pinned launch dies', () => {
  let dir: string
  let pid: number | null
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-ladder-')); pid = null })
  afterEach(() => {
    quitAndKill(`claude-${LADDER_BOT}`, pid)
    rmSync(dir, { recursive: true, force: true })
  })

  test('launches once more fresh, never with --continue, still handing over the DM', async () => {
    const home = join(dir, 'home')
    const sentinelDir = join(dir, 'sentinel')
    const project = join(dir, 'project')
    const transcript = join(dir, `${UUID}.jsonl`)
    const sessions = projectSessionsDir(project, join(home, '.claude'))
    const run = runDirFor(LADDER_BOT, sentinelDir)
    for (const d of [sessions, run, project]) mkdirSync(d, { recursive: true })
    writeFileSync(transcript, '{}\n')
    writeFileSync(join(sessions, 'other.jsonl'), '{}\n')
    writeFileSync(join(run, 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    writeFileSync(join(dir, 'fake-claude'),
      // The failing launch takes the wake file with it: the retry must write it again.
      `#!/bin/bash\necho "$*" >> '${dir}/launches'\ncase " $* " in *" --resume "*) rm -f '${run}/wake.txt'; exit 1;; esac\n${recordAndStay(dir)}`,
      { mode: 0o755 })
    writeFileSync(join(dir, 'spawn.ts'), `
      import { rmSync } from 'fs'
      import { hasResumableSession, spawnSession } from ${JSON.stringify(join(import.meta.dir, 'sentinel.ts'))}
      const project = ${JSON.stringify(project)}
      let launched
      // On a loaded machine the dying fake can still be alive at the first
      // liveness check. That launch is the monitor's business, not this test's:
      // wait for it to be gone and launch again.
      for (let attempt = 0; attempt < 3; attempt++) {
        rmSync(${JSON.stringify(join(dir, 'launches'))}, { force: true })
        launched = await spawnSession(${JSON.stringify(LADDER_BOT)}, { token: 't', label: 'Test Ladder', project },
          { chatId: '1', messageId: '2', author: 'owner', content: 'hi', attachmentCount: 0 })
        if (launched?.resume !== 'pinned') break
        while (alive(launched.pid)) await new Promise(r => setTimeout(r, 100))
      }
      function alive(pid) { try { process.kill(pid, 0); return true } catch { return false } }
      console.log(JSON.stringify({ ...launched, resumable: hasResumableSession(project) }))
      process.exit(0)
    `)

    const child = spawnSync(process.execPath, [join(dir, 'spawn.ts')], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, HOME: home, SENTINEL_DIR: sentinelDir, SENTINEL_CLAUDE_BIN: join(dir, 'fake-claude') },
      timeout: 55000,
    })
    const result = JSON.parse(child.stdout.toString())
    pid = result.pid
    expect(result.resumable).toBe(true)  // --continue would have had something to pick
    expect(result.resume).toBe('fresh')
    expect(pid).not.toBeNull()
    const args = await recordedArgs(dir)
    expect(args).not.toContain('--resume')
    expect(args).not.toContain('--continue')
    expect(args.at(-1)).toBe(WAKE_PROMPT)
    expect(readFileSync(join(run, 'wake.txt'), 'utf8')).toEndWith('message:\nhi')
    const launches = (await waitForFile(join(dir, 'launches'))).match(/--channels/g)
    expect(launches).toHaveLength(2)
    expect(readFileSync(join(dir, 'launches'), 'utf8')).toContain(`--resume ${UUID}`)
  }, 60000)
})

// A real screen and a stand-in for claude: what a note wake hands over.
describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('v23 launch for notes', () => {
  const bot = `test-notelaunch-${process.pid}`
  let dir: string
  let pid: number | null
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-notelaunch-'))
    pid = null
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
  })
  afterEach(() => {
    quitAndKill(`claude-${bot}`, pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(runDirFor(bot), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  test('writes the notes wake file, passes the note prompt, and keeps the notes', async () => {
    const wake = { kind: 'notes' as const, chatId: '200000000000000002', notes: [noteOf(1, { text: 'secret-note-text' })] }
    putNote(runDirFor(bot), wake.notes[0])
    pid = (await spawnSession(bot, { token: 't', label: 'N', project: join(dir, 'project') }, wake))?.pid ?? null
    const args = await recordedArgs(dir)
    expect(args.slice(-2)).toEqual(['--', NOTE_WAKE_PROMPT])
    expect(args[args.indexOf('--name') + 1]).toBe(`bot-${bot}`)
    expect(args.join()).not.toContain('secret-note-text')
    expect(readFileSync(join(runDirFor(bot), 'wake.txt'), 'utf8')).toBe(buildNotesWakeFile(wake))
    expect(readNotes(bot).notes).toHaveLength(1)
  }, 20000)
})

describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('launching in a named project', () => {
  const rv = `test-launch-${process.pid}`
  const run = () => runDirFor(rv)
  let dir: string
  let pid: number | null
  const since = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
  const logged = () => since.read()
  const configFor = (extra: object = {}) => ({
    token: 't', label: 'Launch', project: join(dir, 'default'),
    projects: { work: join(dir, 'work'), play: join(dir, 'play') }, ...extra,
  })
  const choose = (name: string) => { mkdirSync(run(), { recursive: true }); writeFileSync(join(run(), 'project'), `${name}\n`) }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-launch-')))
    pid = null
    since.mark()
    mkdirSync(join(dir, 'work'))
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(dir, 'fake-claude')
    rmSync(run(), { recursive: true, force: true })
  })
  afterEach(() => {
    quitAndKill(`claude-${rv}`, pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(run(), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  test('starts claude in the project folder, and says which project in the log', async () => {
    choose('work')
    const launched = await spawnSession(rv, configFor())
    pid = launched?.pid ?? null
    expect(launched?.resume).toBe('fresh')
    await recordedArgs(dir)
    expect(readFileSync(join(dir, 'done'), 'utf8').trim()).toBe(join(dir, 'work'))
    expect(logged()).toMatch(new RegExp(`\\[${rv}\\] Launch: fresh · permission bypass · project work`))
  }, 20000)

  test('does not say a project for the default one, which keeps creating its folder', async () => {
    const launched = await spawnSession(rv, configFor())
    pid = launched?.pid ?? null
    await recordedArgs(dir)
    expect(readFileSync(join(dir, 'done'), 'utf8').trim()).toBe(join(dir, 'default'))
    expect(logged()).not.toContain(`[${rv}] Launch: fresh · permission bypass · project`)
  }, 20000)

  test('neither launches nor creates a named project whose folder is gone', async () => {
    choose('play')
    const launched = await spawnSession(rv, configFor())
    expect(launched).toBeNull()
    expect(existsSync(join(dir, 'play'))).toBe(false)
    expect(existsSync(join(dir, 'done'))).toBe(false)
    expect(logged()).toContain(`[${rv}] Not launching in project play: its folder does not exist`)
  }, 20000)

  test('does not launch in a named project whose folder is a file', async () => {
    writeFileSync(join(dir, 'play'), 'not a folder')
    choose('play')
    expect(await spawnSession(rv, configFor())).toBeNull()
  }, 20000)

  test('launches in the default project when the current one is no longer configured, and says so', async () => {
    choose('removed')
    const launched = await spawnSession(rv, configFor())
    pid = launched?.pid ?? null
    await recordedArgs(dir)
    expect(readFileSync(join(dir, 'done'), 'utf8').trim()).toBe(join(dir, 'default'))
    expect(readFileSync(join(run(), 'project'), 'utf8').trim()).toBe('default')
    expect(logged()).toContain(`[${rv}] Project removed is no longer configured — back to the default project`)
  }, 20000)

  test('writes projects.txt, privately: default first, then the configured names', async () => {
    const launched = await spawnSession(rv, configFor())
    pid = launched?.pid ?? null
    const file = join(run(), 'projects.txt')
    expect(readFileSync(file, 'utf8')).toBe('default\nwork\n')  // play has no folder: not offered
    expect(mode(file)).toBe(0o600)
  }, 20000)

  test('writes only default for a bot with no projects, and ignores an invalid entry', async () => {
    const launched = await spawnSession(rv, configFor({ projects: { Bad: '/x', work: join(dir, 'work') } }))
    pid = launched?.pid ?? null
    expect(readFileSync(join(run(), 'projects.txt'), 'utf8')).toBe('default\nwork\n')
    expect(logged()).toContain(`[${rv}] projects: "Bad" is not a valid project name — ignored`)
  }, 20000)

  test('allows the touch of a switch request for every listed name, exactly', async () => {
    const launched = await spawnSession(rv, configFor())
    pid = launched?.pid ?? null
    const allow = JSON.parse(readFileSync(join(run(), 'settings.json'), 'utf8')).permissions.allow
    for (const name of ['default', 'work']) {
      expect(allow).toContain(`Bash(touch '${join(run(), 'switch', name)}')`)
    }
    expect(allow).not.toContain(`Bash(touch '${join(run(), 'switch', 'play')}')`)
    expect(allow).toHaveLength(6)  // sleep, new, continue, the two switches and note
  }, 20000)

  test('allows no switch for a bot with no projects, though projects.txt still lists default', async () => {
    const launched = await spawnSession(rv, configFor({ projects: undefined }))
    pid = launched?.pid ?? null
    const listed = readFileSync(join(run(), 'projects.txt'), 'utf8').trim().split('\n')
    const allow = JSON.parse(readFileSync(join(run(), 'settings.json'), 'utf8')).permissions.allow
    expect(listed).toEqual(['default'])
    expect(allow.filter((entry: string) => entry.includes('/switch/'))).toEqual([])
  }, 20000)

  test('creates the switch directory, privately', async () => {
    const launched = await spawnSession(rv, configFor())
    pid = launched?.pid ?? null
    expect(mode(join(run(), 'switch'))).toBe(0o700)
  }, 20000)
})

// The two launches differ only in the project; the folder holds a conversation of
// its own. Runs in a child with a temp HOME, where Claude Code would look for it.
describe.skipIf(!hasScreen)('a named project never continues the conversation its folder already holds', () => {
  const rv = `test-nocont-${process.pid}`
  let dir: string
  let pid: number | null
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-nocont-'))); pid = null })
  afterEach(() => { quitAndKill(`claude-${rv}`, pid); rmSync(dir, { recursive: true, force: true }) })

  const launchIn = async (current: string) => {
    const home = join(dir, 'home')
    const sentinelDir = join(dir, 'sentinel')
    const work = join(dir, 'work')
    const other = join(dir, 'other')
    for (const folder of [work, other]) {
      mkdirSync(folder, { recursive: true })
      mkdirSync(projectSessionsDir(folder, join(home, '.claude')), { recursive: true })
      writeFileSync(join(projectSessionsDir(folder, join(home, '.claude')), 'earlier.jsonl'), '{}\n')
    }
    mkdirSync(runDirFor(rv, sentinelDir), { recursive: true })
    writeFileSync(join(runDirFor(rv, sentinelDir), 'project'), `${current}\n`)
    rmSync(join(dir, 'done'), { force: true })
    writeFileSync(join(dir, 'fake-claude'), `#!/bin/bash\n${recordAndStay(dir)}`, { mode: 0o755 })
    writeFileSync(join(dir, 'spawn.ts'), `
      import { spawnSession } from ${JSON.stringify(join(import.meta.dir, 'sentinel.ts'))}
      const launched = await spawnSession(${JSON.stringify(rv)}, { token: 't', label: 'N', project: ${JSON.stringify(other)}, projects: { work: ${JSON.stringify(work)} } })
      console.log(JSON.stringify(launched))
      process.exit(0)
    `)
    const child = spawnSync(process.execPath, [join(dir, 'spawn.ts')], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, HOME: home, SENTINEL_DIR: sentinelDir, SENTINEL_CLAUDE_BIN: join(dir, 'fake-claude') },
      timeout: 25000,
    })
    const launched = JSON.parse(child.stdout.toString())
    pid = launched?.pid ?? null
    return { launched, args: await recordedArgs(dir) }
  }

  test('the default project does continue it, as before', async () => {
    const { launched, args } = await launchIn('default')
    expect(launched.resume).toBe('continue')
    expect(args).toContain('--continue')
  }, 40000)

  test('the named project starts fresh', async () => {
    const { launched, args } = await launchIn('work')
    expect(launched.resume).toBe('fresh')
    expect(args).not.toContain('--continue')
    expect(args).not.toContain('--resume')
  }, 40000)
})
