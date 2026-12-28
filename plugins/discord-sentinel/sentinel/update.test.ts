// Noticing a new plugin version, and installing it from Discord.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  DEFAULT_RUNTIME_FILES,
  createSyncState,
  dailyUpdateCheck,
  newUpdateState,
  renderMessage,
  runPluginSync,
  updateAnswer,
  type UpdateIO,
} from './sentinel.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'update-test-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const KEY = 'discord-sentinel@discord-sentinel'

/** Claude Code's files for one plugin: installed at `have`, offered at `offered` by its marketplace. */
function fakePlugins(have: string, offered: unknown, opts: { marketplace?: string; scope?: string } = {}) {
  const pluginsDir = join(root, 'plugins')
  const marketplace = join(pluginsDir, 'marketplaces', 'discord-sentinel')
  mkdirSync(join(marketplace, '.claude-plugin'), { recursive: true })
  mkdirSync(join(marketplace, 'plugins', 'p', '.claude-plugin'), { recursive: true })
  writeFileSync(join(marketplace, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({ plugins: [{ name: 'other', source: './plugins/x' }, { name: 'discord-sentinel', source: './plugins/p' }] }))
  setOffered(pluginsDir, offered)
  writeFileSync(join(pluginsDir, 'known_marketplaces.json'),
    JSON.stringify({ [opts.marketplace ?? 'discord-sentinel']: { source: {}, installLocation: marketplace } }))
  writeFileSync(join(pluginsDir, 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { [KEY]: [{ scope: opts.scope ?? 'user', version: have, installPath: join(pluginsDir, 'cache', have) }] },
  }))
  return pluginsDir
}
const setOffered = (pluginsDir: string, version: unknown) =>
  writeFileSync(join(pluginsDir, 'marketplaces', 'discord-sentinel', 'plugins', 'p', '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'discord-sentinel', version }))

function setup(have: string, offered: unknown, opts: Parameters<typeof fakePlugins>[2] & {
  autosync?: boolean
  fail?: (args: string[]) => boolean
  refresh?: (pluginsDir: string) => void
  gate?: Promise<void>
} = {}) {
  const pluginsDir = fakePlugins(have, offered, opts)
  const sentinelDir = join(root, 'sentinel')
  mkdirSync(sentinelDir, { recursive: true })
  const calls: string[] = []
  const told: string[] = []
  const io: UpdateIO = {
    pluginsDir, sentinelDir,
    autosync: opts.autosync ?? true,
    run: async args => {
      calls.push(args.join(' '))
      await opts.gate
      if (args[1] === 'marketplace') opts.refresh?.(pluginsDir)
      return !opts.fail?.(args)
    },
    sync: async () => { calls.push('sync'); return 'ok' },
    daemonVersion: have,
    notify: async message => { told.push(message) },
    state: newUpdateState(),
  }
  return { io, calls, told, pluginsDir, sentinelDir }
}

const finish = (io: UpdateIO) => io.state.work ?? Promise.resolve()

describe('the daily check', () => {
  test('says nothing when the versions match', async () => {
    const { io, told, calls } = setup('2.7.0', '2.7.0')
    await dailyUpdateCheck(io)
    expect(told).toEqual([])
    expect(calls).toEqual(['plugin marketplace update discord-sentinel'])
  })

  test('says nothing for an older version', async () => {
    const { io, told } = setup('2.7.0', '2.6.0')
    await dailyUpdateCheck(io)
    expect(told).toEqual([])
  })

  test('tells once per version, also after a restart', async () => {
    const { io, told, pluginsDir, sentinelDir } = setup('2.7.0', '2.8.0')
    await dailyUpdateCheck(io)
    await dailyUpdateCheck(io)
    expect(told).toEqual(['Version 2.8.0 is out (you have 2.7.0). Send /update to install it.'])
    // A new daemon process: same folder, fresh state.
    const restarted = { ...io, state: newUpdateState() }
    await dailyUpdateCheck(restarted)
    expect(told).toHaveLength(1)
    setOffered(pluginsDir, '2.9.0')
    await dailyUpdateCheck(restarted)
    expect(told).toHaveLength(2)
    expect(told[1]).toContain('Version 2.9.0 is out')
    expect(readFileSync(join(sentinelDir, 'update-told'), 'utf8').trim()).toBe('2.9.0')
  })

  test('offers a pre-release only when it is newer', async () => {
    const newer = setup('2.7.0', '2.8.0-beta.1')
    await dailyUpdateCheck(newer.io)
    expect(newer.told[0]).toContain('Version 2.8.0-beta.1 is out')
    root = mkdtempSync(join(tmpdir(), 'update-test-'))
    const older = setup('2.7.0', '2.7.0-beta.2')
    await dailyUpdateCheck(older.io)
    expect(older.told).toEqual([])
  })

  test('is silent when the refresh fails', async () => {
    const { io, told } = setup('2.7.0', '2.8.0', { fail: () => true })
    await dailyUpdateCheck(io)
    expect(told).toEqual([])
  })

  test('is silent when autosync is off', async () => {
    const { io, told, calls } = setup('2.7.0', '2.8.0', { autosync: false })
    await dailyUpdateCheck(io)
    expect(told).toEqual([])
    expect(calls).toEqual([])
  })
})

describe('/update', () => {
  test('same version: says so and runs nothing more', async () => {
    const { io, calls } = setup('2.7.0', '2.7.0')
    expect(await updateAnswer(io)).toBe('You have the newest version, 2.7.0.')
    expect(calls).toEqual(['plugin marketplace update discord-sentinel'])
  })

  test('an older offer is the newest too', async () => {
    const { io } = setup('2.7.0', '2.6.9')
    expect(await updateAnswer(io)).toBe('You have the newest version, 2.7.0.')
  })

  test('newer: answers at once, then updates the plugin with its scope and syncs', async () => {
    const { io, calls, told } = setup('2.7.0', '2.8.0', { scope: 'user' })
    expect(await updateAnswer(io)).toBe('Installing 2.8.0. The daemon restarts by itself; sessions keep running.')
    await finish(io)
    expect(calls).toEqual([
      'plugin marketplace update discord-sentinel',
      `plugin update ${KEY} --scope user`,
      'sync',
    ])
    expect(told).toEqual([])
  })

  test('the refresh can bring the newer version', async () => {
    const { io, calls } = setup('2.7.0', '2.7.0', { refresh: dir => setOffered(dir, '2.8.0') })
    expect(await updateAnswer(io)).toContain('Installing 2.8.0.')
    await finish(io)
    expect(calls.at(-1)).toBe('sync')
  })

  test('a failed refresh gives what to run by hand, and nothing is installed', async () => {
    const { io, calls } = setup('2.7.0', '2.8.0', { fail: args => args[1] === 'marketplace' })
    const answer = await updateAnswer(io)
    expect(answer).toContain('claude plugin marketplace update discord-sentinel')
    expect(calls).toEqual(['plugin marketplace update discord-sentinel'])
  })

  test('a failed plugin update tells the owner what to run by hand and does not sync', async () => {
    const { io, calls, told } = setup('2.7.0', '2.8.0', { fail: args => args[1] === 'update' })
    expect(await updateAnswer(io)).toContain('Installing 2.8.0.')
    await finish(io)
    expect(calls).not.toContain('sync')
    expect(told).toHaveLength(1)
    expect(told[0]).toContain(`claude plugin update ${KEY}`)
    // The next /update is not stuck behind the failed one.
    expect(io.state.busy).toBe(false)
  })

  test('a failed sync is the sync\'s to announce; the update ends', async () => {
    const { io, told } = setup('2.7.0', '2.8.0')
    io.sync = async () => { throw new Error('boom') }
    await updateAnswer(io)
    await finish(io)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('/doctor')
    expect(io.state.busy).toBe(false)
  })

  test('a second /update while one runs says so', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { io, calls } = setup('2.7.0', '2.8.0', { gate })
    const first = updateAnswer(io)
    expect(await updateAnswer(io)).toBe('An update is already running.')
    release()
    expect(await first).toContain('Installing 2.8.0.')
    await finish(io)
    expect(calls.filter(c => c.startsWith('plugin marketplace'))).toHaveLength(1)
    // Done: asking again works.
    expect(await updateAnswer(io)).toContain('Installing 2.8.0.')
    await finish(io)
  })

  test('with autosync off, this install is updated by hand', async () => {
    const { io, calls } = setup('2.7.0', '2.8.0', { autosync: false })
    expect(await updateAnswer(io)).toBe('This install is updated by hand, not from Discord.')
    expect(calls).toEqual([])
  })

  test('a manifest with junk as its version is not offered', async () => {
    for (const junk of ['latest', '2.8', '2.8.0; rm -rf /', '9.9.9\n@everyone', 7, null]) {
      const { io, calls } = setup('2.7.0', junk)
      const answer = await updateAnswer(io)
      expect(answer).not.toContain('Installing')
      expect(answer).not.toContain('everyone')
      expect(calls).toEqual(['plugin marketplace update discord-sentinel'])
      rmSync(root, { recursive: true, force: true })
      root = mkdtempSync(join(tmpdir(), 'update-test-'))
    }
  })

  test('junk is not told by the daily check either', async () => {
    const { io, told } = setup('2.7.0', '9.9.9\n@everyone')
    await dailyUpdateCheck(io)
    expect(told).toEqual([])
    expect(existsSync(join(io.sentinelDir, 'update-told'))).toBe(false)
  })

  test('a marketplace of another name is not the plugin\'s', async () => {
    const { io, calls } = setup('2.7.0', '2.8.0', { marketplace: 'someone-else' })
    const answer = await updateAnswer(io)
    expect(answer).not.toContain('Installing')
    expect(calls).not.toContain('sync')
  })

  test('an install the plugin list does not know is reported, not guessed at', async () => {
    const { io, pluginsDir } = setup('2.7.0', '2.8.0')
    writeFileSync(join(pluginsDir, 'installed_plugins.json'), JSON.stringify({ plugins: {} }))
    const answer = await updateAnswer(io)
    expect(answer).not.toContain('Installing')
  })
})

describe('the plugin is current but the daemon is older', () => {
  const NEW = '2.7.0'
  let install: Error | null
  /** The real sync, on real folders: the plugin at NEW is installed, the daemon runs OLD. */
  function behind(opts: { breakSource?: boolean } = {}) {
    const made = setup(NEW, NEW)
    const { pluginsDir, sentinelDir } = made
    const source = join(pluginsDir, 'cache', NEW)
    for (const { src } of DEFAULT_RUNTIME_FILES) {
      mkdirSync(join(source, src, '..'), { recursive: true })
      writeFileSync(join(source, src), `${src} ${NEW}\n`)
    }
    writeFileSync(join(source, 'package.json'), JSON.stringify({ version: NEW }))
    writeFileSync(join(source, 'sentinel', 'runtime-files.txt'),
      DEFAULT_RUNTIME_FILES.map(f => `${f.src}\t${f.dst}\t${f.mode.toString(8)}`).join('\n') + '\n')
    mkdirSync(join(source, '.claude-plugin'), { recursive: true })
    writeFileSync(join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: NEW }))
    if (opts.breakSource) rmSync(join(source, 'scripts', 'note.sh'))
    writeFileSync(join(sentinelDir, 'package.json'), JSON.stringify({ version: '2.6.0' }))
    writeFileSync(join(sentinelDir, 'sentinel.ts'), 'old daemon\n')
    const state = createSyncState()
    const sync = (force: boolean) => runPluginSync({
      destDir: sentinelDir, pluginsDir, state, now: () => Date.parse('2026-12-01T00:00:00Z'),
      install: async () => { if (install) throw install },
      notify: async message => { made.told.push(message) },
      selfCheck: async () => {},
      wakingBot: () => undefined,
      restart: () => {},
      force,
    })
    made.io.daemonVersion = '2.6.0'
    made.io.sync = () => sync(true)
    return { ...made, state, sync }
  }
  beforeEach(() => { install = null })

  test('/update installs the daemon without touching the plugin', async () => {
    const { io, calls, told, sentinelDir } = behind()
    calls.length = 0
    expect(await updateAnswer(io)).toContain('Installing 2.7.0.')
    await finish(io)
    expect(calls).toEqual(['plugin marketplace update discord-sentinel'])
    expect(readFileSync(join(sentinelDir, 'sentinel.ts'), 'utf8')).toContain(NEW)
    expect(told).toEqual([renderMessage('sync_done', { version: NEW })])
  })

  test('the daily check does not announce it', async () => {
    const { io, told } = behind()
    await dailyUpdateCheck(io)
    expect(told).toEqual([])
  })

  test('/update goes ahead within the hour after a failure; the timer still waits', async () => {
    const { io, told, sync, sentinelDir } = behind()
    install = new Error('offline')
    expect(await sync(false)).toBe('failed_told')
    install = null
    expect(await sync(false)).toBe('nothing')  // the wait
    expect(readFileSync(join(sentinelDir, 'sentinel.ts'), 'utf8')).toBe('old daemon\n')
    expect(await updateAnswer(io)).toContain('Installing 2.7.0.')
    await finish(io)
    expect(readFileSync(join(sentinelDir, 'sentinel.ts'), 'utf8')).toContain(NEW)
    expect(told).toEqual([renderMessage('sync_failed', { version: NEW }), renderMessage('sync_done', { version: NEW })])
  })

  test('a sync that fails with its own message gives one message in total', async () => {
    const { io, told } = behind()
    install = new Error('offline')
    await updateAnswer(io)
    await finish(io)
    expect(told).toEqual([renderMessage('sync_failed', { version: NEW })])
  })

  test('a sync that fails without a message gives one', async () => {
    const { io, told } = behind({ breakSource: true })
    await updateAnswer(io)
    await finish(io)
    expect(told).toEqual([renderMessage('update_sync_failed', { latest: NEW })])
  })

  test('a sync that another sync holds gives no failure message', async () => {
    const { io, told, state } = behind()
    state.busy = true
    await updateAnswer(io)
    await finish(io)
    expect(told).toEqual([])
    expect(io.state.busy).toBe(false)
  })
})
