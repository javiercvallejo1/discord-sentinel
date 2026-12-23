// Session files, the pin and which conversation a session resumes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import {
  agoText,
  continueConversation,
  chooseResume,
  conversationState,
  conversationExpired,
  hasResumableSession,
  projectSessionsDir,
  readCurrentProject,
  readSessionPin,
  renderMessage,
  resetConversation,
  sameFolder,
  resolveProject,
  runDirFor,
} from './sentinel.ts'
import { UUID, mode } from './test-helpers.ts'

const PROJECT = '/Users/someone/Documents/verinext/lsa'
const ENCODED = '-Users-someone-Documents-verinext-lsa'

describe('projectSessionsDir', () => {
  test('mirrors Claude Code: every non-alphanumeric character becomes "-"', () => {
    expect(projectSessionsDir('/srv/gpt_compliance.logs/v2 beta', '/home/u/.claude'))
      .toBe('/home/u/.claude/projects/-srv-gpt-compliance-logs-v2-beta')
  })

  test('ignores a trailing slash, since Claude resolves cwd without one', () => {
    expect(projectSessionsDir(PROJECT + '/', '/home/u/.claude'))
      .toBe(projectSessionsDir(PROJECT, '/home/u/.claude'))
  })
})

describe('hasResumableSession', () => {
  let claudeDir: string
  beforeEach(() => { claudeDir = mkdtempSync(join(tmpdir(), 'claude-home-')) })
  afterEach(() => { rmSync(claudeDir, { recursive: true, force: true }) })

  test('is false when the project has never had a session', () => {
    expect(hasResumableSession(PROJECT, claudeDir)).toBe(false)
  })

  test('is false when the project dir survives but every .jsonl was swept', () => {
    // What Claude Code's 30-day session cleanup leaves behind: only memory/ remains.
    mkdirSync(join(claudeDir, 'projects', ENCODED, 'memory'), { recursive: true })
    writeFileSync(join(claudeDir, 'projects', ENCODED, 'memory', 'MEMORY.md'), '')
    expect(hasResumableSession(PROJECT, claudeDir)).toBe(false)
  })

  test('is true when a session .jsonl exists under the encoded project dir', () => {
    mkdirSync(join(claudeDir, 'projects', ENCODED), { recursive: true })
    writeFileSync(join(claudeDir, 'projects', ENCODED, '19255c65-9cf3-4773-88a1-305e76667808.jsonl'), '{}\n')
    expect(hasResumableSession(PROJECT, claudeDir)).toBe(true)
  })
})

describe('runDirFor', () => {
  test('is run/<bot> under the sentinel directory, which defaults to SENTINEL_DIR', () => {
    expect(runDirFor('agent-1', '/s')).toBe('/s/run/agent-1')
    if (process.env.SENTINEL_DIR) {
      expect(runDirFor('agent-1')).toBe(join(process.env.SENTINEL_DIR, 'run', 'agent-1'))
    }
  })
})

describe('chooseResume', () => {
  const pin = { sessionId: UUID, transcriptPath: '/t.jsonl', source: 'startup', at: 1 }

  test('resumes the pinned session while its transcript exists', () => {
    expect(chooseResume({ pinFileExists: true, pin, transcriptExists: true, projectHasSessions: true })).toEqual({ kind: 'pinned', sessionId: pin.sessionId })
  })

  test('starts fresh, never --continue, when a pin file exists but cannot be resumed', () => {
    expect(chooseResume({ pinFileExists: true, pin, transcriptExists: false, projectHasSessions: true })).toEqual({ kind: 'fresh' })
    expect(chooseResume({ pinFileExists: true, pin: null, transcriptExists: false, projectHasSessions: true })).toEqual({ kind: 'fresh' })
  })

  test('without a pin file, continues the project conversation if there is one', () => {
    expect(chooseResume({ pinFileExists: false, pin: null, transcriptExists: false, projectHasSessions: true })).toEqual({ kind: 'continue' })
    expect(chooseResume({ pinFileExists: false, pin: null, transcriptExists: false, projectHasSessions: false })).toEqual({ kind: 'fresh' })
  })
})

describe('chooseResume with a reset, a folder and an age', () => {
  const pin = { sessionId: UUID, transcriptPath: '/t.jsonl', source: 'startup', at: 1 }
  const base = { pinFileExists: true, pin, transcriptExists: true, projectHasSessions: true }

  test('a reset marker means fresh, never --continue, whatever else is on disk', () => {
    expect(chooseResume({ ...base, pin: null, transcriptExists: false, reset: true })).toEqual({ kind: 'fresh', why: 'reset' })
    expect(chooseResume({ ...base, reset: true })).toEqual({ kind: 'fresh', why: 'reset' })
  })

  test('a pin from another folder or past its age means fresh, and says why', () => {
    expect(chooseResume({ ...base, sameFolder: false })).toEqual({ kind: 'fresh', why: 'folder' })
    expect(chooseResume({ ...base, expired: true })).toEqual({ kind: 'fresh', why: 'expired' })
    expect(chooseResume({ ...base, sameFolder: true, expired: false })).toEqual({ kind: 'pinned', sessionId: UUID })
  })

  test('an unusable pin file stays fresh without a reason, and the first launch still continues', () => {
    expect(chooseResume({ ...base, transcriptExists: false })).toEqual({ kind: 'fresh' })
    expect(chooseResume({ ...base, pin: null })).toEqual({ kind: 'fresh' })
    expect(chooseResume({ ...base, pinFileExists: false, pin: null })).toEqual({ kind: 'continue' })
  })
})

describe('conversationExpired', () => {
  const now = Date.parse('2026-12-02T12:00:00Z')
  const hours = (n: number) => now - n * 3_600_000

  test('is true only when the transcript is older than the limit', () => {
    expect(conversationExpired(hours(2) - 1, 2, now)).toBe(true)
    expect(conversationExpired(hours(2), 2, now)).toBe(false)
    expect(conversationExpired(hours(1), 2, now)).toBe(false)
    expect(conversationExpired(hours(0.5), 0.25, now)).toBe(true)
  })

  test('is false without a usable limit', () => {
    for (const limit of [undefined, null, 0, -1, NaN, Infinity, '', 'soon', {}]) {
      expect(conversationExpired(hours(1000), limit as any, now)).toBe(false)
    }
    expect(conversationExpired(hours(1000), '2' as any, now)).toBe(false)  // text is not a number
  })
})

describe('the pin file: folder, reset marker, conversation state', () => {
  let dir: string
  let run: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-pinfile-')); run = join(dir, 'run', 'a'); mkdirSync(run, { recursive: true }) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const pinFile = (extra: object = {}) =>
    writeFileSync(join(run, 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: '/t.jsonl', source: 'startup', ...extra }))

  test('reads the folder a session ran in, and tolerates a pin without one', () => {
    pinFile({ cwd: '/work/a' })
    expect(readSessionPin(run)).toMatchObject({ sessionId: UUID, cwd: '/work/a' })
    pinFile()
    expect(readSessionPin(run)!.cwd).toBeUndefined()
    pinFile({ cwd: 7 })
    expect(readSessionPin(run)!.cwd).toBeUndefined()
  })

  test('compares folders by their real paths, and a pin without a folder matches', () => {
    mkdirSync(join(dir, 'real'))
    symlinkSync(join(dir, 'real'), join(dir, 'link'))
    expect(sameFolder(join(dir, 'link'), join(dir, 'real'))).toBe(true)
    expect(sameFolder(join(dir, 'real') + '/', join(dir, 'real'))).toBe(true)
    expect(sameFolder(join(dir, 'real'), join(dir, 'other'))).toBe(false)
    expect(sameFolder(undefined, join(dir, 'real'))).toBe(true)
    expect(sameFolder('/gone/a', '/gone/a')).toBe(true)  // neither exists: the paths themselves
  })

  // `pinned` only when the next launch would resume the conversation, by the
  // rule the launch uses; a pin file that will not be resumed says a new one starts.
  describe('conversationState', () => {
    const folder = () => join(dir, 'project')
    const transcript = () => join(dir, 't.jsonl')
    const saved = (extra: object = {}) => {
      writeFileSync(transcript(), '{}\n')
      pinFile({ transcript_path: transcript(), ...extra })
    }
    const state = (hours?: unknown, now?: number) => conversationState(run, { folder: folder(), hours, now })

    test('is none only when there is no pin file', () => {
      expect(state()).toBe('none')
      expect(conversationState(run)).toBe('none')
    })

    test('is pinned for a pin the next launch resumes', () => {
      mkdirSync(folder())
      saved()
      expect(state()).toBe('pinned')
      saved({ cwd: folder() })
      expect(state(24)).toBe('pinned')
      expect(conversationState(run)).toBe('pinned')  // no launch folder or limit known
    })

    test('says a new conversation starts for everything a launch would not resume', () => {
      mkdirSync(folder())
      resetConversation('a', dir)
      expect(state()).toBe('new-on-next-message')
      writeFileSync(join(run, 'session.json'), '{}\n')  // a pin set aside after a failed resume
      expect(state()).toBe('new-on-next-message')
      writeFileSync(join(run, 'session.json'), 'not json')
      expect(state()).toBe('new-on-next-message')
      pinFile()  // its transcript is gone
      expect(state()).toBe('new-on-next-message')
      expect(conversationState(run)).toBe('new-on-next-message')
    })

    test('says it for a pin made in another folder', () => {
      mkdirSync(folder())
      saved({ cwd: join(dir, 'elsewhere') })
      expect(state()).toBe('new-on-next-message')
    })

    test('says it for a pin past its age limit, and only with a usable limit', () => {
      mkdirSync(folder())
      saved()
      const at = new Date(Date.now() - 3 * 3_600_000)
      utimesSync(transcript(), at, at)
      expect(state(2)).toBe('new-on-next-message')
      expect(state(4)).toBe('pinned')
      for (const nonsense of [undefined, 0, -1, '2', null]) expect(state(nonsense)).toBe('pinned')
    })

    test('never says it for a conversation chosen with /continue, however old', () => {
      mkdirSync(folder())
      saved({ source: 'continue' })
      const at = new Date(Date.now() - 500 * 3_600_000)
      utimesSync(transcript(), at, at)
      expect(state(2)).toBe('pinned')
    })
  })

  describe('resetConversation', () => {
    const read = (name: string) => readFileSync(join(run, name), 'utf8')

    test('keeps the conversation as session.json.previous and leaves a private marker', () => {
      pinFile({ cwd: '/work/a' })
      const before = read('session.json')
      resetConversation('a', dir)
      expect(read('session.json.previous')).toBe(before)
      const marker = JSON.parse(read('session.json'))
      expect(marker.reset).toBe(true)
      expect(Date.parse(marker.at)).toBeGreaterThan(Date.now() - 60_000)
      expect(mode(join(run, 'session.json'))).toBe(0o600)
      expect(readSessionPin(run)).toBeNull()
    })

    test('writes the marker where there is no conversation yet', () => {
      resetConversation('a', dir)
      expect(conversationState(run)).toBe('new-on-next-message')
      expect(existsSync(join(run, 'session.json.previous'))).toBe(false)
    })

    test('never moves a marker to .previous, and keeps one generation', () => {
      pinFile({ cwd: '/work/a' })
      const first = read('session.json')
      resetConversation('a', dir)
      resetConversation('a', dir)
      expect(read('session.json.previous')).toBe(first)
      pinFile({ cwd: '/work/b' })
      const second = read('session.json')
      resetConversation('a', dir)
      expect(read('session.json.previous')).toBe(second)
    })
  })
})

describe('continueConversation', () => {
  const [A, B, C] = ['a', 'b', 'c'].map(c => `${c.repeat(8)}-0000-4000-8000-000000000000`)
  const bot = 'test-cont'
  let dir: string
  let claudeDir: string
  let folder: string
  const config = () => ({ token: 't', label: 'C', project: folder })
  const run = () => runDirFor(bot, dir)
  const pinPath = () => join(run(), 'session.json')
  const previous = () => join(run(), 'session.json.previous')
  const transcript = (id: string) => join(projectSessionsDir(folder, claudeDir), `${id}.jsonl`)
  const NOW = Date.parse('2026-12-01T12:00:00Z')
  const talk = (name: string, hoursAgo: number, content = '{}\n') => {
    const path = join(projectSessionsDir(folder, claudeDir), name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    const at = new Date(NOW - hoursAgo * 3_600_000)
    utimesSync(path, at, at)
  }
  const pinTo = (id: string) => {
    mkdirSync(run(), { recursive: true })
    writeFileSync(pinPath(), JSON.stringify({ session_id: id, transcript_path: transcript(id), cwd: folder, source: 'startup' }))
  }
  const go = () => continueConversation(bot, config(), dir, claudeDir, NOW)
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-continue-'))
    claudeDir = join(dir, 'claude')
    folder = join(dir, 'project')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test('pins the most recently used other conversation, keeping the one it had', () => {
    talk(`${A}.jsonl`, 1); talk(`${B}.jsonl`, 5); talk(`${C}.jsonl`, 3)
    pinTo(A)
    const before = readFileSync(pinPath(), 'utf8')
    expect(go()).toEqual({ ok: true, sessionId: C, lastUsedAt: NOW - 3 * 3_600_000, folder })
    expect(JSON.parse(readFileSync(pinPath(), 'utf8'))).toEqual({
      session_id: C, transcript_path: transcript(C), cwd: folder, source: 'continue', at: '2026-12-01T12:00:00.000Z',
    })
    expect(mode(pinPath())).toBe(0o600)
    expect(readFileSync(previous(), 'utf8')).toBe(before)
    expect(readdirSync(run()).sort()).toEqual(['session.json', 'session.json.previous'])
  })

  test('has no current one after a reset, and leaves .previous as it is', () => {
    talk(`${A}.jsonl`, 1); talk(`${B}.jsonl`, 5)
    pinTo(A)
    resetConversation(bot, dir)
    const kept = readFileSync(previous(), 'utf8')
    expect(go()).toMatchObject({ ok: true, sessionId: A })
    expect(readFileSync(previous(), 'utf8')).toBe(kept)
  })

  test('takes the newest where the bot has no pin file yet', () => {
    talk(`${A}.jsonl`, 5); talk(`${B}.jsonl`, 1)
    expect(go()).toMatchObject({ ok: true, sessionId: B })
    expect(existsSync(previous())).toBe(false)
  })

  test('breaks a tie by the greater name', () => {
    talk(`${B}.jsonl`, 2); talk(`${C}.jsonl`, 2); talk(`${A}.jsonl`, 2)
    expect(go()).toMatchObject({ sessionId: C })
  })

  test('counts only non-empty regular <uuid>.jsonl files directly in the folder, and writes nothing without one', () => {
    expect(go()).toEqual({ ok: false, reason: 'none', folder })  // no sessions directory at all
    talk(`${A}.jsonl`, 9)
    pinTo(A)
    const before = readFileSync(pinPath(), 'utf8')
    talk(`${B}.jsonl`, 1, '')
    talk('notes.jsonl', 1)
    talk(`${C}.txt`, 1)
    talk(join('sub', `${C}.jsonl`), 1)
    mkdirSync(transcript('dddddddd-0000-4000-8000-000000000000'))
    symlinkSync(transcript(A), transcript('eeeeeeee-0000-4000-8000-000000000000'))
    expect(go()).toEqual({ ok: false, reason: 'none', folder })
    expect(readFileSync(pinPath(), 'utf8')).toBe(before)
    expect(readdirSync(run())).toEqual(['session.json'])
  })

  test('looks in the folder of the current project', () => {
    const work = join(dir, 'work')
    mkdirSync(join(projectSessionsDir(work, claudeDir)), { recursive: true })
    writeFileSync(join(projectSessionsDir(work, claudeDir), `${B}.jsonl`), '{}\n')
    talk(`${A}.jsonl`, 1)
    mkdirSync(run(), { recursive: true })
    writeFileSync(join(run(), 'project'), 'work\n')
    expect(continueConversation(bot, { ...config(), projects: { work } }, dir, claudeDir)).toMatchObject({ sessionId: B, folder: work })
  })

  test('says the files failed, and changes nothing', () => {
    talk(`${A}.jsonl`, 1); talk(`${B}.jsonl`, 2)
    pinTo(A)
    const before = readFileSync(pinPath(), 'utf8')
    mkdirSync(join(previous(), 'keep'), { recursive: true })
    expect(go()).toEqual({ ok: false, reason: 'files', folder })
    expect(readFileSync(pinPath(), 'utf8')).toBe(before)
    expect(readdirSync(run()).sort()).toEqual(['session.json', 'session.json.previous'])
    rmSync(run(), { recursive: true })
    writeFileSync(run(), 'not a directory')
    expect(go()).toEqual({ ok: false, reason: 'files', folder })
  })
})

describe('the words for /continue', () => {
  test('are the contract notices', () => {
    const vars = { label: 'A', path: '/p', when: '2 hours ago' }
    expect(renderMessage('continue_done', vars))
      .toBe('**A** will pick up the conversation last used 2 hours ago in `/p` with your next message. The one it had is kept on disk.')
    expect(renderMessage('continue_none', vars)).toBe('**A** found no other conversation in `/p`. Nothing changed.')
    expect(renderMessage('continue_failed', vars))
      .toBe('⚠️ **A** could not change conversation: its saved conversation file could not be replaced. Nothing changed. Run /doctor.')
  })

  test('count whole units, rounded down', () => {
    const s = 1000, m = 60 * s, h = 60 * m, d = 24 * h
    const cases: Array<[number, string]> = [
      [-5 * m, 'less than a minute ago'], [0, 'less than a minute ago'], [59 * s + 999, 'less than a minute ago'],
      [m, '1 minute ago'], [2 * m - 1, '1 minute ago'], [2 * m, '2 minutes ago'], [h - 1, '59 minutes ago'],
      [h, '1 hour ago'], [2 * h, '2 hours ago'], [d - 1, '23 hours ago'],
      [d, '1 day ago'], [2 * d - 1, '1 day ago'], [40 * d, '40 days ago'],
    ]
    for (const [ms, text] of cases) expect(agoText(ms)).toBe(text)
  })
})

describe('readSessionPin', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-pin-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const valid = { session_id: UUID, transcript_path: '/t.jsonl', source: 'resume', at: '2026-01-01T00:00:00Z' }
  const write = (value: unknown) =>
    writeFileSync(join(dir, 'session.json'), typeof value === 'string' ? value : JSON.stringify(value))

  test('takes "at" from the file mtime in milliseconds, not from the JSON', () => {
    write(valid)
    const mtime = Date.parse('2026-11-30T12:00:00.500Z')
    utimesSync(join(dir, 'session.json'), mtime / 1000, mtime / 1000)
    const pin = readSessionPin(dir)!
    expect(pin).toMatchObject({ sessionId: UUID, transcriptPath: '/t.jsonl', source: 'resume' })
    expect(Math.abs(pin.at - mtime)).toBeLessThan(1)
  })

  test('returns null when there is no file', () => {
    expect(readSessionPin(dir)).toBeNull()
    expect(readSessionPin(join(dir, 'missing'))).toBeNull()
  })

  test('returns null for text that is not a JSON object', () => {
    for (const bad of ['', '{ "session_id":', 'null', '"text"', '[]']) {
      write(bad)
      expect(readSessionPin(dir)).toBeNull()
    }
  })

  test('returns null when session_id is not a UUID', () => {
    for (const id of ['../../x', '', `${UUID}'; rm -rf x`, 42, undefined]) {
      write({ ...valid, session_id: id })
      expect(readSessionPin(dir)).toBeNull()
    }
  })

  test('returns null when transcript_path is missing or empty', () => {
    for (const path of [undefined, '', 7]) {
      write({ ...valid, transcript_path: path })
      expect(readSessionPin(dir)).toBeNull()
    }
  })
})

describe('the current project', () => {
  const rv = `test-cur-${process.pid}`
  const run = () => runDirFor(rv)
  const config = { token: 't', label: 'Cur', project: '/srv/default', projects: { work: '/srv/work', play: '/srv/play' } }
  const say = (text: string) => { mkdirSync(run(), { recursive: true }); writeFileSync(join(run(), 'project'), text) }
  beforeEach(() => rmSync(run(), { recursive: true, force: true }))
  afterEach(() => rmSync(run(), { recursive: true, force: true }))

  test('is the default project when nothing is written, or the name is default or empty', () => {
    for (const text of [null, '', '\n', 'default\n', '  default  ']) {
      if (text !== null) say(text)
      expect(resolveProject(rv, config)).toMatchObject({ name: 'default', folder: '/srv/default', named: false })
    }
  })

  test('is the named project, read from the first line, with its folder', () => {
    say('  work \nignored\n')
    expect(resolveProject(rv, config)).toEqual({
      name: 'work', folder: '/srv/work', named: true, projects: { work: '/srv/work', play: '/srv/play' },
    })
    expect(readCurrentProject(rv)).toBe('work')
  })

  test('is the default for a name that is not configured, and for text that is not a name', () => {
    for (const text of ['gone', 'Work', '../x', 'a b', 'x'.repeat(40), 'default/../work']) {
      say(text)
      expect(resolveProject(rv, config)).toMatchObject({ name: 'default', named: false })
    }
    expect(readCurrentProject(rv)).toBe('default')
  })

  test('reads the file as the hook and the doctor do: space and tab trimmed, nothing else, and nothing big', () => {
    say('work \t\n')
    expect(readCurrentProject(rv)).toBe('work')
    for (const text of ['work\r\n', 'work\f\n', 'work\v\n', '\nwork\n']) {
      say(text)
      expect(readCurrentProject(rv)).toBe('default')
    }
    say('work\n' + 'x'.repeat(5000))  // a name is short: a big file is not one
    expect(readCurrentProject(rv)).toBe('default')
    say('a'.repeat(5_000_000))
    expect(readCurrentProject(rv)).toBe('default')
  })

  test('falls back to the default folder of the daemon for a bot with no project of its own', () => {
    expect(resolveProject(rv, { token: 't', label: 'Cur' }).folder).toBe(resolveProject(rv, { token: 't', label: 'Cur' }).folder)
    expect(resolveProject(rv, { token: 't', label: 'Cur' }).named).toBe(false)
  })
})

describe('chooseResume in a named project', () => {
  const pin = { sessionId: UUID, transcriptPath: '/t.jsonl', source: 'startup', at: 1 }

  test('never continues: no pin file means fresh, whatever the folder holds', () => {
    const none = { pinFileExists: false, pin: null, transcriptExists: false, projectHasSessions: true }
    expect(chooseResume({ ...none, namedProject: true })).toEqual({ kind: 'fresh' })
    expect(chooseResume({ ...none, namedProject: false })).toEqual({ kind: 'continue' })
    expect(chooseResume(none)).toEqual({ kind: 'continue' })
  })

  test('resumes a pin that is in order', () => {
    expect(chooseResume({ pinFileExists: true, pin, transcriptExists: true, projectHasSessions: true, namedProject: true }))
      .toEqual({ kind: 'pinned', sessionId: UUID })
  })
})

describe('sameFolder when the pin must say where it ran', () => {
  test('a pin without a folder matches the default project only', () => {
    expect(sameFolder(undefined, '/srv/work')).toBe(true)
    expect(sameFolder(undefined, '/srv/work', true)).toBe(false)
    expect(sameFolder('/srv/work', '/srv/work', true)).toBe(true)
    expect(sameFolder('/srv/play', '/srv/work', true)).toBe(false)
  })
})
