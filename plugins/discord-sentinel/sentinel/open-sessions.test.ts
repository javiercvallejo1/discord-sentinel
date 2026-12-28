// /sessions: listing the owner's open sessions.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  listOpenSessions,
  readTranscriptTail,
  sessionsAnswer,
  sessionNumbers,
  projectSessionsDir,
  type AgentsRun,
} from './sentinel.ts'

const NOW = 1_790_000_000_000
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const minutes = (n: number) => n * 60_000

let root: string
let claudeDir: string
let work: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'test-open-sessions-'))
  claudeDir = join(root, 'claude')
  work = join(root, 'work')
  mkdirSync(work, { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const record = (type: string, at: number, extra: object = {}) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), ...extra })
const said = (at: number, text: string) => record('assistant', at, { message: { content: [{ type: 'text', text }] } })
const asked = (at: number, input: object) =>
  record('assistant', at, { message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', input }] } })
const user = (at: number) => record('user', at, { message: { content: 'hi' } })

/** Writes the transcript of session `n` in folder `cwd`, last written `at`. */
function transcript(n: number, cwd: string, lines: string[], at = NOW) {
  const dir = projectSessionsDir(cwd, claudeDir)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${ID(n)}.jsonl`)
  writeFileSync(path, lines.map(l => `${l}\n`).join(''))
  utimesSync(path, at / 1000, at / 1000)
  return path
}

const entry = (n: number, extra: object = {}) => ({
  pid: 1000 + n, cwd: join(work, `p${n}`), kind: 'interactive', startedAt: NOW - minutes(100), sessionId: ID(n), name: `session-${n}`, status: 'idle', ...extra,
})
const run = (entries: unknown): AgentsRun => async () => JSON.stringify(entries)
const deps = (agents: AgentsRun, extra: object = {}) => ({ runAgents: agents, botPids: () => new Set<number>(), tmpDirs: [join(root, 'scratch')], claudeDir, now: () => NOW, ...extra })

/** Entry n, with a transcript whose last turn was `ago` minutes ago. */
function open(n: number, ago: number, words = `words ${n}`, extra: object = {}) {
  const e = entry(n, extra)
  mkdirSync(e.cwd, { recursive: true })
  transcript(n, e.cwd, [user(NOW - minutes(ago + 1)), said(NOW - minutes(ago), words)])
  return e
}

describe('readTranscriptTail', () => {
  test('gives the last turn, the last words and the newest permission mode', () => {
    const path = transcript(1, work, [
      user(NOW - minutes(30)),
      JSON.stringify({ type: 'permission-mode', permissionMode: 'plan' }),
      said(NOW - minutes(20), 'first'),
      JSON.stringify({ type: 'permission-mode', permissionMode: 'acceptEdits' }),
      said(NOW - minutes(10), 'second'),
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'x' }),
    ])
    expect(readTranscriptTail(path)).toMatchObject({ lastTurnAt: NOW - minutes(10), lastWords: 'second', permissionMode: 'acceptEdits' })
  })

  test('skips a turn without text, and a side chain', () => {
    const path = transcript(1, work, [
      said(NOW - minutes(30), 'the real one'),
      record('assistant', NOW - minutes(20), { message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
      record('assistant', NOW - minutes(10), { isSidechain: true, message: { content: [{ type: 'text', text: 'helper' }] } }),
    ])
    const tail = readTranscriptTail(path)
    expect(tail.lastWords).toBe('the real one')
  })

  test('finds the question of the last AskUserQuestion', () => {
    const path = transcript(1, work, [
      user(NOW - minutes(5)),
      asked(NOW - minutes(4), { questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'A', description: 'first' }, { label: 'B' }] }] }),
    ])
    expect(readTranscriptTail(path).question).toBe('Which one?\n1. A: first\n2. B')
  })

  test('a file that cannot be read says nothing', () => {
    expect(readTranscriptTail(join(root, 'missing.jsonl'))).toEqual({})
  })

  test('reads on past a big last record', () => {
    const path = transcript(1, work, [said(NOW - minutes(9), 'old words'), record('attachment', NOW - minutes(8), { pad: 'x'.repeat(200_000) })])
    expect(readTranscriptTail(path).lastWords).toBe('old words')
  })
})

describe('listOpenSessions', () => {
  test('leaves out bots, other kinds, temporary folders and sessions without a transcript', async () => {
    const keep = open(1, 5)
    const bot = open(2, 5, 'x', { pid: 4242 })
    const named = open(3, 5, 'x', { name: 'bot-someone' })
    const other = open(4, 5, 'x', { kind: 'background' })
    const tmp = entry(5, { cwd: join(root, 'scratch', 'x') })
    mkdirSync(tmp.cwd, { recursive: true })
    transcript(5, tmp.cwd, [said(NOW, 'x')])
    const noFile = entry(6)
    const result = await listOpenSessions(deps(run([keep, bot, named, other, tmp, noFile]), { botPids: () => new Set([4242]) }))
    expect(result).toMatchObject({ ok: true })
    expect(result.ok && result.sessions.map(s => s.sessionId)).toEqual([ID(1)])
  })

  test('puts idle and waiting first, the most recent first, then the busy ones', async () => {
    const entries = [
      open(1, 50, 'a', { status: 'busy' }), open(2, 30, 'b'), open(3, 10, 'c', { status: 'waiting', waitingFor: 'input needed' }),
      open(4, 20, 'd', { status: 'busy' }), open(5, 40, 'e'),
    ]
    const result = await listOpenSessions(deps(run(entries)))
    expect(result.ok && result.sessions.map(s => s.sessionId)).toEqual([ID(3), ID(2), ID(5), ID(4), ID(1)])
  })

  test('at most 15', async () => {
    const entries = Array.from({ length: 20 }, (_, i) => open(i + 1, i + 1))
    const result = await listOpenSessions(deps(run(entries)))
    expect(result.ok && result.sessions.length).toBe(15)
  })

  test.each([
    ['not json', 'nope'],
    ['not an array', '{"a":1}'],
    ['empty', ''],
  ])('junk from claude agents: %s', async (_name, output) => {
    expect(await listOpenSessions(deps(async () => output))).toEqual({ ok: false, reason: 'unusable' })
  })

  test('claude agents failing', async () => {
    expect(await listOpenSessions(deps(async () => { throw new Error('unknown command agents') }))).toEqual({ ok: false, reason: 'unusable' })
  })

  test('drops the entries that are not sessions, keeps the rest', async () => {
    const good = open(1, 5)
    const result = await listOpenSessions(deps(run([null, 5, 'x', { sessionId: 'not-a-uuid', cwd: work, kind: 'interactive', status: 'idle' }, { ...entry(2), status: 'sleeping' }, { ...entry(3), cwd: 'relative' }, good])))
    expect(result.ok && result.sessions.map(s => s.sessionId)).toEqual([ID(1)])
  })

  test('helpers of an agent team are left out, by the name in their first records only', async () => {
    const helper = open(1, 5)
    const lead = open(2, 5)
    const late = open(3, 5)
    transcript(1, helper.cwd, [record('attachment', NOW, { agentName: 'helper-1', teamName: 'team' }), said(NOW, 'x')])
    // A session that leads helpers names them far into its file.
    transcript(2, lead.cwd, [said(NOW - minutes(9), 'lead'), ...Array.from({ length: 3 }, () => record('attachment', NOW, { pad: 'x'.repeat(30_000) })), record('user', NOW, { agentName: 'helper-2', teamName: 'team' })])
    transcript(3, late.cwd, [said(NOW, 'plain')])
    // Claude Code writes this for any session its owner gave a name.
    const named = open(4, 5)
    transcript(4, named.cwd, [JSON.stringify({ type: 'agent-name', agentName: 'a name' }), said(NOW, 'named')])
    const result = await listOpenSessions(deps(run([helper, lead, late, named])))
    expect(result.ok && result.sessions.map(s => s.sessionId).sort()).toEqual([ID(2), ID(3), ID(4)])
  })

  test('a folder that is gone is left out', async () => {
    const e = entry(1, { cwd: join(root, 'gone') })
    transcript(1, e.cwd, [said(NOW, 'x')])
    rmSync(e.cwd, { recursive: true, force: true })
    const result = await listOpenSessions(deps(run([e])))
    expect(result.ok && result.sessions).toEqual([])
  })
})

describe('sessionsAnswer', () => {
  test('lists with numbers, name, last two folders, state and last words on one line', async () => {
    const e = open(1, 12, 'Line one\n\nline   two')
    const text = await sessionsAnswer('test-bot', deps(run([e])))
    const parts = e.cwd.split('/').slice(-2).join('/')
    expect(text).toContain('1. **session-1**')
    expect(text).toContain(parts)
    expect(text).toContain('idle 12 minutes')
    expect(text).toContain('Line one line two')
    expect(text.split('\n').filter(l => l.startsWith('1.')).length).toBe(1)
  })

  test('a waiting session with a question shows the question, cut the same way', async () => {
    const e = entry(1, { status: 'waiting', waitingFor: 'input needed' })
    mkdirSync(e.cwd, { recursive: true })
    transcript(1, e.cwd, [said(NOW - minutes(4), 'before'), asked(NOW - minutes(3), { questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] })])
    const text = await sessionsAnswer('test-bot', deps(run([e])))
    expect(text).toContain('"Which one? 1. A 2. B"')
    expect(text).not.toContain('before')
  })

  test('a waiting session says what it waits for', async () => {
    const e = open(1, 3, 'x', { status: 'waiting', waitingFor: 'input needed' })
    expect(await sessionsAnswer('test-bot', deps(run([e])))).toContain('waiting (input needed) 3 minutes')
  })

  test('the last words are cut at 120 characters, by code points', async () => {
    const e = open(1, 1, '😀'.repeat(200))
    const text = await sessionsAnswer('test-bot', deps(run([e])))
    expect(text).toContain('😀'.repeat(120) + '…')
    expect(text).not.toContain('😀'.repeat(121))
  })

  test('stays under 2000 characters and numbers only what it shows', async () => {
    const entries = Array.from({ length: 15 }, (_, i) => open(i + 1, i + 1, 'w'.repeat(300), { name: 'n'.repeat(60) }))
    const text = await sessionsAnswer('test-bot', deps(run(entries)))
    expect(text.length).toBeLessThan(2000)
    const shown = text.split('\n').filter(l => /^\d+\. /.test(l)).length
    expect(shown).toBeGreaterThan(3)
    expect(sessionNumbers('test-bot', NOW)?.length).toBe(shown)
  })

  test('nothing open', async () => {
    expect(await sessionsAnswer('test-bot', deps(run([])))).toContain('No session of yours')
  })

  test('an unusable claude agents gets one clear message', async () => {
    const text = await sessionsAnswer('test-bot', deps(async () => { throw new Error('boom') }))
    expect(text).toContain('could not list')
    expect(text).not.toContain('boom')
  })

  test('the list is kept per bot for an hour', async () => {
    const e = open(1, 5)
    await sessionsAnswer('test-bot-a', deps(run([e])))
    expect(sessionNumbers('test-bot-a', NOW + minutes(59))).toEqual([ID(1)])
    expect(sessionNumbers('test-bot-a', NOW + minutes(61))).toBeUndefined()
    expect(sessionNumbers('test-bot-b', NOW)).toBeUndefined()
  })

  test('a new list replaces the old one', async () => {
    await sessionsAnswer('test-bot', deps(run([open(1, 5)])))
    await sessionsAnswer('test-bot', deps(run([open(2, 5)])))
    expect(sessionNumbers('test-bot', NOW)).toEqual([ID(2)])
  })
})
