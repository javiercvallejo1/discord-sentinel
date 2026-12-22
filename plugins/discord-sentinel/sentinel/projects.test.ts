// Projects: parsing, switching and settling.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parseProjects, readCurrentProject, settleProject, switchProject, runDirFor } from './sentinel.ts'
import { mode } from './test-helpers.ts'

// ── Projects: configuration, state files and the launch ───────────────────────
describe('parseProjects', () => {
  test('keeps the entries with a valid name and an absolute folder', () => {
    expect(parseProjects({ work: '/srv/work', 'a-b_c9': '/x', '0lead': '/y' }))
      .toEqual({ projects: { work: '/srv/work', 'a-b_c9': '/x', '0lead': '/y' }, problems: [] })
  })

  test('ignores, with a line each, an invalid name, the reserved one and a folder that is not absolute', () => {
    const { projects, problems } = parseProjects({
      work: '/srv/work', Work: '/a', '-x': '/a', 'a b': '/a', ['x'.repeat(33)]: '/a', '': '/a',
      default: '/a', rel: 'relative/dir', num: 7, nil: null, empty: '',
    })
    expect(projects).toEqual({ work: '/srv/work' })
    expect(problems).toHaveLength(10)
    expect(problems.join('\n')).toContain('"default" is reserved')
    expect(problems.every(line => line.startsWith('projects: '))).toBe(true)
  })

  test('a name is shown JSON-quoted in its line, and a value never', () => {
    const { problems } = parseProjects({ 'bad\nname': '/a', ok: 'secret-relative-value' })
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('"bad\\nname"')
    expect(problems.join()).not.toContain('secret-relative-value')
  })

  test('ignores a value that is not an object, saying so, but not an absent one', () => {
    for (const bad of [[], 'work', 7, true]) {
      const { projects, problems } = parseProjects(bad)
      expect(projects).toEqual({})
      expect(problems).toEqual(['projects: must be an object of names and folders — ignored'])
    }
    for (const none of [undefined, null]) expect(parseProjects(none)).toEqual({ projects: {}, problems: [] })
  })
})

// ── Projects: switching ───────────────────────────────────────────────────────
describe('switchProject', () => {
  const bot = 'test-switch'
  let root: string
  let work: string
  let config: any
  const run = () => runDirFor(bot, root)
  const file = (name: string) => join(run(), name)
  const read = (name: string) => readFileSync(file(name), 'utf8')
  const pinOf = (id: string) => JSON.stringify({ session_id: id, transcript_path: join(root, `${id}.jsonl`), cwd: root, source: 'startup' })
  const PIN_A = '11111111-1111-4111-8111-111111111111'
  const PIN_B = '22222222-2222-4222-8222-222222222222'
  const PIN_C = '33333333-3333-4333-8333-333333333333'
  const current = () => readCurrentProject(bot, root)

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-switch-')))
    work = join(root, 'work')
    mkdirSync(work)
    mkdirSync(run(), { recursive: true, mode: 0o700 })
    config = { token: 't', label: 'S', project: join(root, 'default'), projects: { work, gone: join(root, 'gone-folder') } }
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  test('parks the pin of the project it leaves, puts a marker in the new one, and records the name', () => {
    writeFileSync(file('session.json'), pinOf(PIN_A))
    expect(switchProject(bot, 'work', config, root)).toEqual({ ok: true, from: 'default', to: 'work', changed: true })
    expect(read('pins/default.json')).toBe(pinOf(PIN_A))
    expect(JSON.parse(read('session.json'))).toMatchObject({ reset: true })
    expect(read('project').trim()).toBe('work')
    expect(mode(file('pins'))).toBe(0o700)
    expect(mode(file('pins/default.json'))).toBe(0o600)
    expect(mode(file('project'))).toBe(0o600)
    expect(readdirSync(run()).filter(n => n.includes('.tmp-'))).toEqual([])
  })

  test('a round trip gives back the conversation it left, byte for byte', () => {
    writeFileSync(file('session.json'), pinOf(PIN_A))
    switchProject(bot, 'work', config, root)
    writeFileSync(file('session.json'), pinOf(PIN_B))  // work gets a conversation of its own
    expect(switchProject(bot, 'default', config, root)).toMatchObject({ ok: true, from: 'work', to: 'default' })
    expect(read('session.json')).toBe(pinOf(PIN_A))
    expect(read('pins/work.json')).toBe(pinOf(PIN_B))
    expect(current()).toBe('default')
    expect(switchProject(bot, 'work', config, root)).toMatchObject({ ok: true })
    expect(read('session.json')).toBe(pinOf(PIN_B))
  })

  test('going to the default project with nothing parked leaves no pin file, as for a bot never pinned', () => {
    switchProject(bot, 'work', config, root)
    expect(switchProject(bot, 'default', config, root)).toMatchObject({ ok: true })
    expect(existsSync(file('session.json'))).toBe(false)
  })

  test('a reset marker is parked too, and restored', () => {
    switchProject(bot, 'work', config, root)  // default had no pin: marker in work
    const marker = read('session.json')
    writeFileSync(file('session.json'), JSON.stringify({ reset: true, at: '2026-01-01T00:00:00.000Z' }) + '\n')
    switchProject(bot, 'default', config, root)
    switchProject(bot, 'work', config, root)
    expect(JSON.parse(read('session.json'))).toEqual({ reset: true, at: '2026-01-01T00:00:00.000Z' })
    expect(marker).not.toBe('')
  })

  test('moves session.json.previous with its project, and drops a rejected leftover', () => {
    writeFileSync(file('session.json'), pinOf(PIN_B))
    writeFileSync(file('session.json.previous'), pinOf(PIN_A))
    writeFileSync(file('session.json.rejected'), pinOf(PIN_C))
    switchProject(bot, 'work', config, root)
    expect(read('pins/default.previous.json')).toBe(pinOf(PIN_A))
    expect(existsSync(file('session.json.previous'))).toBe(false)
    expect(existsSync(file('session.json.rejected'))).toBe(false)
    switchProject(bot, 'default', config, root)
    expect(read('session.json')).toBe(pinOf(PIN_B))
    expect(read('session.json.previous')).toBe(pinOf(PIN_A))
    expect(existsSync(file('pins/default.previous.json'))).toBe(false)
  })

  test('is a no-op for the project it is already in', () => {
    writeFileSync(file('session.json'), pinOf(PIN_A))
    expect(switchProject(bot, 'default', config, root)).toEqual({ ok: true, from: 'default', to: 'default', changed: false })
    expect(read('session.json')).toBe(pinOf(PIN_A))
    expect(existsSync(file('pins'))).toBe(false)
    expect(existsSync(file('project'))).toBe(false)
  })

  test('refuses a named project whose folder is missing or is not a folder, changing nothing', () => {
    writeFileSync(file('session.json'), pinOf(PIN_A))
    expect(switchProject(bot, 'gone', config, root)).toEqual({ ok: false, reason: 'folder', current: 'default' })
    writeFileSync(join(root, 'afile'), 'x')
    expect(switchProject(bot, 'work', { ...config, projects: { work: join(root, 'afile') } }, root)).toMatchObject({ ok: false, reason: 'folder' })
    expect(readdirSync(run()).sort()).toEqual(['session.json'])
    expect(read('session.json')).toBe(pinOf(PIN_A))
    expect(existsSync(join(root, 'gone-folder'))).toBe(false)  // and never created
  })

  test('refuses a name that is not configured', () => {
    for (const name of ['nope', 'Work', '../x', 'default/../work', '']) {
      expect(switchProject(bot, name, config, root)).toMatchObject({ ok: false, reason: 'unknown', current: 'default' })
    }
    expect(readdirSync(run())).toEqual([])
  })

  test('may go back to the default project even if its folder is missing', () => {
    switchProject(bot, 'work', config, root)
    expect(existsSync(config.project)).toBe(false)
    expect(switchProject(bot, 'default', config, root)).toMatchObject({ ok: true })
  })

  test('a failure while parking changes nothing and says the bot is still where it was', () => {
    writeFileSync(file('session.json'), pinOf(PIN_A))
    writeFileSync(file('pins'), 'in the way')  // pins/ cannot be made
    expect(switchProject(bot, 'work', config, root)).toEqual({ ok: false, reason: 'files', current: 'default' })
    expect(read('session.json')).toBe(pinOf(PIN_A))
    expect(existsSync(file('project'))).toBe(false)
  })

  test('a failure after the name is written puts everything back: the bot is still where it was, with its own pin', () => {
    writeFileSync(file('session.json'), pinOf(PIN_A))
    mkdirSync(file('pins/work.json'), { recursive: true })  // installing the target's pin cannot rename over a folder
    const result = switchProject(bot, 'work', config, root)
    expect(result).toEqual({ ok: false, reason: 'files', current: 'default' })
    expect(current()).toBe('default')
    expect(read('session.json')).toBe(pinOf(PIN_A))
    expect(existsSync(file('pins/default.json'))).toBe(false)
  })

  test('restoring a parked pin leaves no pin of the other project behind, in either direction', () => {
    writeFileSync(file('session.json'), pinOf(PIN_A))
    switchProject(bot, 'work', config, root)
    writeFileSync(file('session.json.rejected'), pinOf(PIN_C))  // as a failed resume in work would leave
    switchProject(bot, 'default', config, root)
    expect(existsSync(file('session.json.rejected'))).toBe(false)
    expect(read('session.json')).toBe(pinOf(PIN_A))
  })
})

describe('settleProject', () => {
  const bot = 'test-settle'
  let root: string
  const run = () => runDirFor(bot, root)
  beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'sentinel-settle-'))); mkdirSync(run(), { recursive: true }) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  test('leaves a configured current project alone', () => {
    const work = join(root, 'work')
    mkdirSync(work)
    writeFileSync(join(run(), 'project'), 'work\n')
    expect(settleProject(bot, { token: 't', label: 'S', projects: { work } }, root)).toMatchObject({ name: 'work', named: true })
    expect(readFileSync(join(run(), 'project'), 'utf8')).toBe('work\n')
  })

  test('moves a bot whose current project is no longer configured to default, keeping its conversation parked', () => {
    const id = '11111111-1111-4111-8111-111111111111'
    writeFileSync(join(run(), 'project'), 'removed\n')
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: id, transcript_path: '/t', cwd: '/old' }))
    const resolved = settleProject(bot, { token: 't', label: 'S', project: join(root, 'd') }, root)
    expect(resolved).toMatchObject({ name: 'default', named: false })
    expect(readFileSync(join(run(), 'project'), 'utf8').trim()).toBe('default')
    expect(JSON.parse(readFileSync(join(run(), 'pins/removed.json'), 'utf8')).session_id).toBe(id)
    expect(existsSync(join(run(), 'session.json'))).toBe(false)
  })

  test('does nothing for a bot that never chose a project, or whose file holds junk', () => {
    expect(settleProject(bot, { token: 't', label: 'S' }, root)).toMatchObject({ name: 'default' })
    writeFileSync(join(run(), 'project'), '../etc\n')
    expect(settleProject(bot, { token: 't', label: 'S' }, root)).toMatchObject({ name: 'default' })
    expect(existsSync(join(run(), 'pins'))).toBe(false)
  })
})
