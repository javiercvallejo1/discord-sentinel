// /take and /back: a bot carries on with a copy of one of the owner's own sessions.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  type Taken,
  backAsleep,
  chooseResume,
  claudeLaunchLine,
  conversationState,
  consumeTakeLost,
  currentCopy,
  forgetSessionList,
  handleWake,
  newBotState,
  parseTake,
  permissionFromTranscript,
  projectSessionsDir,
  readLastCopy,
  readTaken,
  readSessionPin,
  renderMessage,
  resolveProject,
  respawnFresh,
  returnOnDisk,
  runDirFor,
  sessionsAnswer,
  settleProject,
  settleTake,
  spawnSession,
  stricterMode,
  switchProject,
  takeAsleep,
  takeOnDisk,
} from './sentinel.ts'
import { hasScreen, recordedArgs, recordAndStay, quitAndKill } from './test-helpers.ts'

const NOW = 1_790_000_000_000
const ORIGINAL = '00000000-0000-4000-8000-000000000001'
const COPY = '00000000-0000-4000-8000-000000000002'
const OWN = '00000000-0000-4000-8000-0000000000aa'
const OTHER = '00000000-0000-4000-8000-000000000003'
const MODES = ['plan', 'manual', 'dontAsk', 'acceptEdits', 'auto', 'bypass'] as const

let root: string
let desk: string  // The folder of the owner's session
let own: string  // The bot's own folder
let claudeDir: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'test-take-'))
  desk = join(root, 'desk')
  own = join(root, 'own')
  claudeDir = join(root, 'claude')
  mkdirSync(desk); mkdirSync(own)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const record = (type: string, at: number, extra: object = {}) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), ...extra })
const said = (at: number, text: string) => record('assistant', at, { message: { content: [{ type: 'text', text }] } })
const mode = (m: string) => JSON.stringify({ type: 'permission-mode', permissionMode: m })

function transcript(id: string, cwd: string, lines: string[], at = NOW) {
  const dir = projectSessionsDir(cwd, claudeDir)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${id}.jsonl`)
  writeFileSync(path, lines.map(l => `${l}\n`).join(''))
  utimesSync(path, at / 1000, at / 1000)
  return path
}

// ── On disk ───────────────────────────────────────────────────────────────────
describe('taking and returning, on disk', () => {
  const bot = 'test-take-disk'
  const run = () => runDirFor(bot, root)
  const file = (name: string) => join(run(), name)
  let target: Taken
  const OWN_PIN = JSON.stringify({ session_id: OWN, transcript_path: '/own/t.jsonl', cwd: '/own', source: 'resume', at: 'x' }) + '\n'
  const OWN_AT = new Date(1_700_000_000_000)

  beforeEach(() => {
    mkdirSync(run(), { recursive: true })
    for (const [name, content] of [['session.json', OWN_PIN], ['session.json.previous', '{"previous":1}\n'], ['session.json.rejected', '{"rejected":1}\n']]) {
      writeFileSync(file(name), content)
      utimesSync(file(name), OWN_AT, OWN_AT)
    }
    target = { sessionId: ORIGINAL, name: 'architecture', cwd: desk, transcriptPath: transcript(ORIGINAL, desk, [said(NOW, 'hi')]), permissionMode: 'manual', at: NOW }
  })
  const own3 = () => ['session.json', 'session.json.previous', 'session.json.rejected'].map(n => existsSync(file(n)) ? [readFileSync(file(n), 'utf8'), statSync(file(n)).mtimeMs] : null)
  const before = () => [[OWN_PIN, OWN_AT.getTime()], ['{"previous":1}\n', OWN_AT.getTime()], ['{"rejected":1}\n', OWN_AT.getTime()]]

  test('a take pins the original to be forked, and parks the bot\'s own files', () => {
    expect(takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })).toEqual({ ok: true })
    expect(readTaken(bot, root)).toMatchObject({ sessionId: ORIGINAL, name: 'architecture', cwd: desk, permissionMode: 'manual' })
    const pin = readSessionPin(run())
    expect(pin).toMatchObject({ sessionId: ORIGINAL, source: 'take', cwd: desk })
    expect(existsSync(file('session.json.previous'))).toBe(false)
    expect(existsSync(file('session.json.rejected'))).toBe(false)
    expect(readFileSync(join(run(), 'taken', 'session.json'), 'utf8')).toBe(OWN_PIN)
  })

  test('the bot works in the taken folder, as a named project: never created, never --continue', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    const where = resolveProject(bot, { token: 't', label: 'L', project: own }, root)
    expect(where).toMatchObject({ folder: desk, named: true, name: 'taken', taken: { name: 'architecture' } })
  })

  test('a return puts the bot\'s own files back byte for byte, with their file times', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    expect(returnOnDisk(bot, { sentinelDir: root })).toMatchObject({ ok: true, copy: null })
    expect(own3()).toEqual(before())
    expect(readTaken(bot, root)).toBeNull()
    expect(existsSync(join(run(), 'taken'))).toBe(false)
  })

  test('a bot that had no pin has none again', () => {
    for (const n of ['session.json', 'session.json.previous', 'session.json.rejected']) rmSync(file(n))
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    returnOnDisk(bot, { sentinelDir: root })
    expect(own3()).toEqual([null, null, null])
  })

  test('the copy that was used is remembered for /take last, and one never used is not', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    returnOnDisk(bot, { sentinelDir: root })
    expect(readLastCopy(bot, root)).toBeNull()

    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    const copyPath = transcript(COPY, desk, [said(NOW, 'copy')])
    writeFileSync(file('session.json'), JSON.stringify({ session_id: COPY, transcript_path: copyPath, cwd: desk, source: 'fork' }))
    expect(currentCopy(bot, root)).toEqual({ sessionId: COPY, transcriptPath: copyPath })
    expect(returnOnDisk(bot, { sentinelDir: root })).toMatchObject({ ok: true, copy: { sessionId: COPY } })
    expect(readLastCopy(bot, root)).toMatchObject({ copyId: COPY, sessionId: ORIGINAL, cwd: desk })
    // A newer take that is never used forgets it.
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    returnOnDisk(bot, { sentinelDir: root })
    expect(readLastCopy(bot, root)).toBeNull()
  })

  test('/take last pins the copy itself, with no new fork', () => {
    const copyPath = transcript(COPY, desk, [said(NOW, 'copy')])
    takeOnDisk(bot, target, { copyId: COPY, copyTranscriptPath: copyPath }, { sentinelDir: root, now: NOW })
    const pin = readSessionPin(run())!
    expect(pin).toMatchObject({ sessionId: COPY, source: 'fork', cwd: desk })
    expect(chooseResume({ pinFileExists: true, pin, transcriptExists: true, projectHasSessions: false, namedProject: true, taken: true })).toEqual({ kind: 'pinned', sessionId: COPY })
  })

  for (const failAt of ['park', 'pin', 'clear', 'mark']) {
    test(`a take that fails at ${failAt} changes nothing`, () => {
      const step = (name: string) => { if (name === failAt) throw new Error('disk') }
      expect(takeOnDisk(bot, target, undefined, { sentinelDir: root, step })).toEqual({ ok: false })
      expect(own3()).toEqual(before())
      expect(readTaken(bot, root)).toBeNull()
      expect(existsSync(join(run(), 'taken'))).toBe(false)
    })

    test(`a crash at ${failAt} of a take is settled: the bot's own files come back, or the take stands`, () => {
      const step = (name: string) => { if (name === failAt) throw new Error('crash') }
      takeOnDisk(bot, target, undefined, { sentinelDir: root, step, undo: false })
      expect(settleTake(bot, { sentinelDir: root }).taken).toBeNull()
      expect(own3()).toEqual(before())
      expect(readTaken(bot, root)).toBeNull()
    })
  }

  for (const failAt of ['restore', 'last', 'unmark']) {
    test(`a return that fails at ${failAt} leaves the bot on its take`, () => {
      takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
      const pinned = readFileSync(file('session.json'), 'utf8')
      const step = (name: string) => { if (name === failAt) throw new Error('disk') }
      expect(returnOnDisk(bot, { sentinelDir: root, step })).toEqual({ ok: false })
      expect(readTaken(bot, root)).not.toBeNull()
      expect(readFileSync(file('session.json'), 'utf8')).toBe(pinned)
      expect(existsSync(file('session.json.previous'))).toBe(false)
    })

    test(`a crash at ${failAt} of a return is settled: the take stands, or the return is finished`, () => {
      takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
      const step = (name: string) => { if (name === failAt) throw new Error('crash') }
      returnOnDisk(bot, { sentinelDir: root, step, undo: false })
      const settled = settleTake(bot, { sentinelDir: root })
      if (failAt === 'restore') {  // Nothing was done yet
        expect(settled.taken).not.toBeNull()
        return
      }
      expect(settled).toMatchObject({ taken: null })
      expect(own3()).toEqual(before())
      expect(readTaken(bot, root)).toBeNull()
    })
  }

  test('a crash in a take of /take last leaves a fork pin: the bot\'s own files come back', () => {
    const copyPath = transcript(COPY, desk, [said(NOW, 'copy')])
    const step = (name: string) => { if (name === 'mark') throw new Error('crash') }
    takeOnDisk(bot, target, { copyId: COPY, copyTranscriptPath: copyPath }, { sentinelDir: root, step, undo: false })
    expect(readSessionPin(run())?.source).toBe('fork')
    expect(settleTake(bot, { sentinelDir: root }).taken).toBeNull()
    expect(own3()).toEqual(before())
  })

  describe('when the bot\'s own folder is the taken folder', () => {
    const SAME = JSON.stringify({ session_id: OWN, transcript_path: '/own/t.jsonl', cwd: '', source: 'resume', at: 'x' }) + '\n'
    const samePin = () => SAME.replace('"cwd":""', `"cwd":${JSON.stringify(desk)}`)
    beforeEach(() => {
      writeFileSync(file('session.json'), samePin())
      utimesSync(file('session.json'), OWN_AT, OWN_AT)
    })
    const same = () => [[samePin(), OWN_AT.getTime()], ...before().slice(1)]

    for (const failAt of ['park', 'pin', 'clear', 'mark']) {
      test(`a crash at ${failAt} of a take is settled`, () => {
        const step = (name: string) => { if (name === failAt) throw new Error('crash') }
        takeOnDisk(bot, target, undefined, { sentinelDir: root, step, undo: false })
        expect(settleTake(bot, { sentinelDir: root }).taken).toBeNull()
        expect(own3()).toEqual(same())
      })
    }

    for (const failAt of ['last', 'unmark']) {
      test(`a crash at ${failAt} of a return is finished, not taken for a take in the bot's own conversation`, () => {
        takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
        const step = (name: string) => { if (name === failAt) throw new Error('crash') }
        returnOnDisk(bot, { sentinelDir: root, step, undo: false })
        expect(settleTake(bot, { sentinelDir: root }).taken).toBeNull()
        expect(readTaken(bot, root)).toBeNull()
        expect(own3()).toEqual(same())
        expect(readLastCopy(bot, root)).toBeNull()
      })
    }
  })

  test('a copy that never wrote a turn is forked again from the original, not started fresh', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    // The hook wrote the copy's id; the session died before its first turn.
    writeFileSync(file('session.json'), JSON.stringify({ session_id: COPY, transcript_path: join(claudeDir, 'missing.jsonl'), cwd: desk, source: 'fork' }))
    expect(settleTake(bot, { sentinelDir: root }).taken).not.toBeNull()
    expect(readSessionPin(run())).toMatchObject({ sessionId: ORIGINAL, source: 'take' })
  })

  test('the taken folder gone ends the take', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    rmSync(desk, { recursive: true })
    const settled = settleTake(bot, { sentinelDir: root })
    expect(settled).toMatchObject({ taken: null, repaired: 'gone' })
    expect(own3()).toEqual(before())
  })

  test('the original and the copy both gone ends the take', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    rmSync(target.transcriptPath)
    expect(settleTake(bot, { sentinelDir: root })).toMatchObject({ taken: null, repaired: 'gone' })
    expect(own3()).toEqual(before())
  })

  test('files that disagree end the take', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    writeFileSync(file('session.json'), '{"reset":true}\n')
    expect(settleTake(bot, { sentinelDir: root })).toMatchObject({ taken: null, repaired: 'inconsistent' })
    expect(own3()).toEqual(before())
  })

  test('a taken.json that is junk is no take', () => {
    for (const junk of ['nope', '[]', JSON.stringify({ session_id: 'x' }), JSON.stringify({ ...target, session_id: ORIGINAL, cwd: 'relative', transcript_path: '/a', permission_mode: 'manual', at: 1 })]) {
      writeFileSync(file('taken.json'), junk)
      expect(readTaken(bot, root)).toBeNull()
    }
  })

  test('while taken, the project machinery leaves the bot\'s own project alone', () => {
    const config = { token: 't', label: 'L', project: own, projects: { work: desk } }
    switchProject(bot, 'work', config, root)
    const parked = readFileSync(file('project'), 'utf8')
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    expect(switchProject(bot, 'default', config, root)).toMatchObject({ ok: false })
    delete (config as any).projects
    expect(settleProject(bot, config, root)).toMatchObject({ named: true, taken: { name: 'architecture' } })
    expect(readFileSync(file('project'), 'utf8')).toBe(parked)
  })

  test('the age limit does not apply to a taken conversation', () => {
    takeOnDisk(bot, target, undefined, { sentinelDir: root, now: NOW })
    const old = new Date(Date.now() - 50 * 3_600_000)
    utimesSync(target.transcriptPath, old, old)
    const state = (taken: boolean) => conversationState(run(), { folder: desk, hours: 1, named: true, taken })
    expect(state(true)).toBe('pinned')
  })

  test('a session\'s name is cleaned for display', () => {
    const marks = { ...target, name: 'a "b"\n`c` @everyone ' + 'x'.repeat(100) }
    takeOnDisk(bot, marks, undefined, { sentinelDir: root, now: NOW })
    const shown = resolveProject(bot, { token: 't', label: 'L' }, root).taken!.name
    expect(shown).not.toMatch(/["`\n]/)
    expect(Array.from(shown).length).toBeLessThanOrEqual(40)
  })
})

// ── The permission mode ───────────────────────────────────────────────────────
describe('permission modes', () => {
  const rank = (m: string) => ({ plan: 0, manual: 1, dontAsk: 1, acceptEdits: 2, auto: 3, bypass: 4 } as Record<string, number>)[m]

  test('the stricter of the two, for every pair; the bot\'s own when they are as strict', () => {
    for (const own of MODES) for (const original of MODES) {
      const got = stricterMode(own, original)
      expect(rank(got)).toBe(Math.min(rank(own), rank(original)))
      if (rank(own) <= rank(original)) expect(got).toBe(own)
      else expect(got).toBe(original)
    }
  })

  test('the transcript\'s names, and default for anything else', () => {
    expect(['bypassPermissions', 'auto', 'acceptEdits', 'default', 'dontAsk', 'plan'].map(permissionFromTranscript))
      .toEqual(['bypass', 'auto', 'acceptEdits', 'manual', 'dontAsk', 'plan'])
    for (const unknown of [undefined, '', 'bypass', 'yolo', 'manual']) expect(permissionFromTranscript(unknown)).toBe('manual')
  })
})

// ── Launching ─────────────────────────────────────────────────────────────────
describe('the launch of a take', () => {
  const pin = (source: string) => ({ sessionId: ORIGINAL, transcriptPath: '/t', cwd: desk, source, at: 0 })
  const choose = (source: string, taken: boolean) => chooseResume({ pinFileExists: true, pin: pin(source), transcriptExists: true, projectHasSessions: false, namedProject: true, taken })

  test('the first launch forks the original; the pin the hook writes next resumes the copy as it is', () => {
    expect(choose('take', true)).toEqual({ kind: 'pinned', sessionId: ORIGINAL, fork: true })
    for (const source of ['fork', 'resume', 'compact', 'clear']) expect(choose(source, true)).toEqual({ kind: 'pinned', sessionId: ORIGINAL })
    const line = (resume: any) => claudeLaunchLine({ claudeBin: '/c', resume, wake: false })
    expect(line(choose('take', true))).toContain(`--resume '${ORIGINAL}' --fork-session`)
    expect(line(choose('fork', true))).not.toContain('--fork-session')
  })

  test('a pin that says take is no pin for a bot that is not on a take: the owner\'s session is never opened a second time', () => {
    expect(choose('take', false)).toEqual({ kind: 'fresh' })
  })
})

// ── /take and /back, asleep ───────────────────────────────────────────────────
describe.skipIf(!process.env.SENTINEL_DIR)('/take and /back, with the daemon', () => {
  const bot = `test-take-bot-${process.pid}`
  const other = `test-take-other-${process.pid}`
  const run = () => runDirFor(bot)
  const file = (name: string) => join(run(), name)
  const OWN_PIN = JSON.stringify({ session_id: OWN, transcript_path: '/own/t.jsonl', cwd: '/own', source: 'resume', at: 'x' }) + '\n'
  let agents: unknown
  let registered: Map<string, any>
  const state = () => newBotState({ token: 't', label: 'Test Take', project: own })
  const entry = (extra: object = {}) => ({ pid: 4001, cwd: desk, kind: 'interactive', startedAt: NOW, sessionId: ORIGINAL, name: 'architecture', status: 'idle', ...extra })
  const sessions = () => ({
    runAgents: async () => { if (agents instanceof Error) throw agents; return JSON.stringify(agents) },
    botPids: () => new Set<number>(), tmpDirs: [join(root, 'scratch')], claudeDir, now: () => NOW + 60_000,
  })
  const deps = () => ({ sessions: sessions(), bots: () => registered.entries() })
  const list = () => sessionsAnswer(bot, sessions())
  const take = async (rest: string, s = state()) => takeAsleep(bot, s, parseTake(rest) as any, deps())

  beforeEach(() => {
    forgetSessionList(bot)
    agents = [entry()]
    registered = new Map([[bot, state()], [other, newBotState({ token: 't', label: 'Other Bot' })]])
    transcript(ORIGINAL, desk, [mode('acceptEdits'), said(NOW - 60_000, 'I did the thing. Which database should I use?')])
    rmSync(run(), { recursive: true, force: true }); rmSync(runDirFor(other), { recursive: true, force: true })
    mkdirSync(run(), { recursive: true })
    writeFileSync(file('session.json'), OWN_PIN)
  })
  afterEach(() => { rmSync(run(), { recursive: true, force: true }); rmSync(runDirFor(other), { recursive: true, force: true }) })

  test('answers with the name, folder and the end of what it said, then what happens next; nothing is launched', async () => {
    await list()
    const out = await take('1')
    expect(out.ok).toBe(true)
    expect(out.text).toContain('**architecture**')
    expect(out.text).toContain(desk)
    expect(out.text).toContain('> I did the thing. Which database should I use?')
    expect(out.text).toContain('Your next message carries on with a copy of it here. The session at your desk stays as it is. **/back** returns to my own conversation.')
    expect(readTaken(bot)).toMatchObject({ sessionId: ORIGINAL, permissionMode: 'acceptEdits' })
    expect(readSessionPin(run())).toMatchObject({ sessionId: ORIGINAL, source: 'take' })
  })

  test('says the mode when it is not the bot\'s own', async () => {
    await list()
    expect((await take('1')).text).toContain('Permissions: acceptEdits')
    backAsleep(bot, state())
    transcript(ORIGINAL, desk, [mode('bypassPermissions'), said(NOW, 'x')])
    await list()
    expect((await take('1')).text).not.toContain('Permissions:')
  })

  test('for an open dialog says that it cannot be read from here, and the copy is told', async () => {
    agents = [entry({ status: 'waiting', waitingFor: 'input needed' })]
    await list()
    const out = await take('1')
    expect(out.text).toContain('It has a dialog open on its screen, and I cannot read it from here. Send **ask me again** to get the question here.')
    expect(out.text.length).toBeLessThan(2000)
    expect(readTaken(bot)).toMatchObject({ dialog: true })
    backAsleep(bot, state())
    agents = [entry({ status: 'idle' })]
    await list()
    expect((await take('1')).text).not.toContain('dialog')
    expect(readTaken(bot)?.dialog).toBeUndefined()
  })

  test('cuts a long last message to its end, within one Discord message', async () => {
    const words = Array.from({ length: 4000 }, (_, i) => `word${i}`).join(' ')
    transcript(ORIGINAL, desk, [said(NOW, words)])
    await list()
    const out = await take('1')
    expect(out.text.length).toBeLessThan(2000)
    expect(out.text).toContain('word3999')
    expect(out.text).not.toContain('word0 ')
  })

  test('/take with no list, an unknown number, usage, or an old list', async () => {
    expect((await take('1')).text).toBe(renderMessage('take_no_list', {}))
    await list()
    expect((await take('9')).text).toBe(renderMessage('take_unknown_number', { n: '9' }))
    expect((await take('')).text).toContain('/take <number>')
    expect((await take('later')).text).toContain('/take <number>')
  })

  test('the number refers to the list that was sent, also when the sessions changed since', async () => {
    const second = entry({ sessionId: OTHER, name: 'second', cwd: join(root, 'second'), pid: 4002 })
    mkdirSync(second.cwd)
    transcript(OTHER, second.cwd, [said(NOW - 10 * 60_000, 'older')])
    agents = [entry(), second]
    await list()
    // A newer one appears and would take number 1 in a new list; /take 1 still means the one sent as 1.
    const newest = entry({ sessionId: COPY, name: 'newest', cwd: join(root, 'newest'), pid: 4003 })
    mkdirSync(newest.cwd)
    transcript(COPY, newest.cwd, [said(NOW + 30_000, 'newer')])
    agents = [newest, second, entry()]
    expect((await take('1')).text).toContain('**architecture**')
  })

  test('a session that has since gone is not taken', async () => {
    await list()
    agents = []
    expect((await take('1')).text).toBe(renderMessage('take_gone', {}))
    expect(readTaken(bot)).toBeNull()
  })

  test('a session that became busy is refused, and nothing changes', async () => {
    await list()
    agents = [entry({ status: 'busy' })]
    expect((await take('1')).text).toBe(renderMessage('take_busy', {}))
    expect(readTaken(bot)).toBeNull()
    expect(readFileSync(file('session.json'), 'utf8')).toBe(OWN_PIN)
  })

  test('junk from claude agents is one clear message', async () => {
    await list()
    agents = new Error('unknown command')
    expect((await take('1')).text).toBe(renderMessage('take_unavailable', {}))
  })

  test('refuses a session another bot has taken, naming it; a removed bot\'s leftover does not count', async () => {
    mkdirSync(runDirFor(other), { recursive: true })
    writeFileSync(join(runDirFor(other), 'taken.json'), JSON.stringify({ session_id: ORIGINAL, name: 'x', cwd: desk, transcript_path: '/t', permission_mode: 'manual', at: 1 }))
    await list()
    expect((await take('1')).text).toBe(renderMessage('take_taken', { bot: 'Other Bot' }))
    registered.delete(other)
    expect((await take('1')).ok).toBe(true)
  })

  test('a bot already on a take is told to go back first', async () => {
    await list()
    await take('1')
    await list()
    expect((await take('1')).text).toContain('/back')
  })

  test('a bot that woke during the wait is not taken', async () => {
    await list()
    const s = state()
    const slow = { ...deps(), sessions: { ...sessions(), runAgents: async () => { s.status = 'spawning'; return JSON.stringify(agents) } } }
    expect((await takeAsleep(bot, s, parseTake('1') as any, slow)).text).toBe(renderMessage('take_raced', { label: 'Test Take' }))
    expect(readTaken(bot)).toBeNull()
  })

  test('/back says which conversation comes next, and where the copy can be opened once it was used', async () => {
    const s = state()
    expect(backAsleep(bot, s).text).toBe(renderMessage('back_none', { label: 'Test Take' }))
    await list()
    await take('1')
    const unused = backAsleep(bot, s)
    expect(unused.text).toContain('back on its own conversation')
    expect(unused.text).not.toContain('--resume')
    await list()
    await take('1')
    const copyPath = transcript(COPY, desk, [said(NOW, 'copy')])
    writeFileSync(file('session.json'), JSON.stringify({ session_id: COPY, transcript_path: copyPath, cwd: desk, source: 'fork' }))
    const used = backAsleep(bot, s)
    expect(used.text).toContain(`/resume ${COPY}`)
    expect(used.text).toContain(`claude --resume ${COPY}`)
    expect(used.text).toContain(desk)
    expect(readFileSync(file('session.json'), 'utf8')).toBe(OWN_PIN)
  })

  test('/take last goes back to the copy it came back from, without a new fork', async () => {
    await list()
    await take('1')
    const copyPath = transcript(COPY, desk, [said(NOW, 'the copy said this')])
    writeFileSync(file('session.json'), JSON.stringify({ session_id: COPY, transcript_path: copyPath, cwd: desk, source: 'fork' }))
    backAsleep(bot, state())
    const out = await take('last')
    expect(out.ok).toBe(true)
    expect(out.text).toContain('the copy said this')
    expect(readSessionPin(run())).toMatchObject({ sessionId: COPY, source: 'fork' })
    backAsleep(bot, state())
    rmSync(copyPath)
    expect((await take('last')).text).toBe(renderMessage('take_last_none', {}))
  })

  test('/take last is refused while that copy is open at the desk: one conversation is never opened twice', async () => {
    await list()
    await take('1')
    const copyPath = transcript(COPY, desk, [said(NOW, 'the copy said this')])
    writeFileSync(file('session.json'), JSON.stringify({ session_id: COPY, transcript_path: copyPath, cwd: desk, source: 'fork' }))
    backAsleep(bot, state())
    for (const status of ['idle', 'waiting', 'busy']) {
      agents = [entry(), entry({ pid: 4002, sessionId: COPY, status })]
      expect(await take('last')).toEqual({ ok: false, text: renderMessage('take_last_open', {}) })
      expect(readTaken(bot)).toBeNull()
      expect(readFileSync(file('session.json'), 'utf8')).toBe(OWN_PIN)
    }
    agents = new Error('no such command')
    expect((await take('last')).text).toBe(renderMessage('take_unavailable', {}))
    agents = [entry()]
    expect((await take('last')).ok).toBe(true)
  })

  test('/back says to leave an open dialog unanswered, only when there was one', async () => {
    const used = async () => {
      await list()
      await take('1')
      const copyPath = transcript(COPY, desk, [said(NOW, 'copy')])
      writeFileSync(file('session.json'), JSON.stringify({ session_id: COPY, transcript_path: copyPath, cwd: desk, source: 'fork' }))
      return backAsleep(bot, state()).text
    }
    expect(await used()).not.toContain('Esc')
    agents = [entry({ status: 'waiting', waitingFor: 'input needed' })]
    expect(await used()).toContain('press Esc')
  })

  test('a removed bot\'s take leaves the files of the others alone', async () => {
    await list()
    await take('1')
    registered.delete(bot)
    expect(readTaken(bot)).not.toBeNull()
  })

  // ── Through handleWake ──────────────────────────────────────────────────────
  describe('as a DM to an asleep bot', () => {
    let replies: string[]
    let spawned: any[]
    let notices: string[]
    let launch: { pid: number; resume: 'pinned' } | null
    const io = () => ({
      isRegistered: () => true,
      reply: async (_: unknown, text: string) => { replies.push(text) },
      disconnect: async () => {},
      spawn: async (_: string, __: unknown, wake: unknown) => { spawned.push(wake); return launch },
      notify: async (message: string) => { notices.push(message) },
      connect: async (_: string, s: any) => { s.status = 'idle' },
      take: deps(),
    })
    const dm = (content: string) => ({ channel_id: '1', id: '2', author: { id: '42', username: 'owner' }, content, attachments: [] })
    beforeEach(() => { replies = []; spawned = []; notices = []; launch = { pid: 999_999, resume: 'pinned' } })

    test('/sessions then /take 1 answers and starts nothing', async () => {
      await list()
      const s = state()
      await handleWake(bot, s, dm('/take 1'), io())
      expect(replies).toHaveLength(1)
      expect(replies[0]).toContain('architecture')
      expect([spawned.length, s.status, s.lastWakeAt]).toEqual([0, 'idle', undefined])
      expect(readTaken(bot)).not.toBeNull()
    })

    test('/take 1 with text answers, then wakes the bot with the text', async () => {
      await list()
      const s = state()
      await handleWake(bot, s, dm('/take 1 which database?'), io())
      expect(replies[0]).toContain('architecture')
      expect(replies).toContain(renderMessage('wake_ack', { label: 'Test Take' }))
      expect(spawned).toHaveLength(1)
      expect(spawned[0].content).toBe('which database?')
      expect(s.status).toBe('active')
    })

    test('/take with text refused takes nothing and wakes nothing', async () => {
      const s = state()
      await handleWake(bot, s, dm('/take 1 hello'), io())
      expect(replies).toEqual([renderMessage('take_no_list', {})])
      expect([spawned.length, s.status]).toEqual([0, 'idle'])
    })

    test('/sleep changes nothing: the take stays', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      await handleWake(bot, state(), dm('/sleep'), io())
      expect(readTaken(bot)).not.toBeNull()
    })

    test('/back is answered at once and wakes nothing', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      replies = []
      await handleWake(bot, state(), dm('/back'), io())
      expect(replies[0]).toContain('back on its own conversation')
      expect(readTaken(bot)).toBeNull()
      expect(spawned).toHaveLength(0)
    })

    test('/new on a take returns first, then starts a new conversation in the bot\'s own project', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      replies = []
      await handleWake(bot, state(), dm('/new'), io())
      expect(readTaken(bot)).toBeNull()
      expect(replies[0]).toContain('Left the copy of **architecture**')
      expect(replies[0]).toContain(renderMessage('new_done', { label: 'Test Take' }))
      expect(JSON.parse(readFileSync(file('session.json'), 'utf8')).reset).toBe(true)
      expect(JSON.parse(readFileSync(file('session.json.previous'), 'utf8')).session_id).toBe(OWN)
    })

    test('/continue on a take returns first', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      replies = []
      await handleWake(bot, state(), dm('/continue'), { ...io(), claudeDir })
      expect(readTaken(bot)).toBeNull()
      expect(replies[0]).toContain('Left the copy')
    })

    test('/project <name> on a take returns first, then switches', async () => {
      const s = newBotState({ token: 't', label: 'Test Take', project: own, projects: { work: join(root, 'work') } })
      mkdirSync(join(root, 'work'))
      await list()
      await handleWake(bot, s, dm('/take 1'), io())
      replies = []
      await handleWake(bot, s, dm('/project work'), io())
      expect(readTaken(bot)).toBeNull()
      expect(replies[0]).toContain('Left the copy')
      expect(replies[0]).toContain('**work**')
    })

    test('/new with text returns first and wakes the bot on a new conversation', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      replies = []
      await handleWake(bot, state(), dm('/new hello'), io())
      expect(readTaken(bot)).toBeNull()
      expect(spawned[0].content).toBe('hello')
    })

    test('a take whose folder is gone is ended, and the message is not passed on', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      rmSync(desk, { recursive: true })
      replies = []
      const s = state()
      await handleWake(bot, s, dm('carry on'), io())
      expect(replies).toEqual([renderMessage('take_lost', { label: 'Test Take', name: 'architecture' })])
      expect(spawned).toHaveLength(0)
      expect([readTaken(bot), s.status]).toEqual([null, 'idle'])
      expect(readFileSync(file('session.json'), 'utf8')).toBe(OWN_PIN)
    })

    test('a message wakes the bot on the copy: no other conversation is started', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      const s = state()
      await handleWake(bot, s, dm('go ahead'), io())
      expect(spawned[0].content).toBe('go ahead')
      expect(readTaken(bot)).not.toBeNull()
    })

    test('a launch that fails on a take returns the bot and says so', async () => {
      await list()
      await handleWake(bot, state(), dm('/take 1'), io())
      launch = null
      replies = []
      const s = state()
      // The real spawn: the copy cannot be opened because the original is gone.
      const real = { ...io(), spawn: spawnSession }
      rmSync(join(projectSessionsDir(desk, claudeDir), `${ORIGINAL}.jsonl`))
      await handleWake(bot, s, dm('go ahead'), real)
      expect(readTaken(bot)).toBeNull()
      expect(replies.some(r => r.includes('could not open its copy'))).toBe(true)
      expect(readFileSync(file('session.json'), 'utf8')).toBe(OWN_PIN)
    })
  })

  test('a copy that did not come up before it was ready is never replaced by a fresh conversation', async () => {
    await list()
    await take('1')
    const s = state()
    s.status = 'spawning'
    s.pendingWake = { chatId: '1', messageId: '2', author: 'o', content: 'x', attachmentCount: 0 } as any
    const notes: string[] = []
    const io = {
      isRegistered: () => true, listScreenIds: () => [], captureScreen: () => null, notify: async (m: string) => { notes.push(m) },
      connect: async (_: string, st: any) => { st.status = 'idle' }, claudeDir,
      spawn: async () => { throw new Error('a fresh launch must not happen') },
    }
    await respawnFresh(bot, s, io as any)
    expect(readTaken(bot)).toBeNull()
    expect(readFileSync(file('session.json'), 'utf8')).toBe(OWN_PIN)
    expect(s.status).toBe('idle')
    expect(consumeTakeLost(bot)).toBeUndefined()
  })
})

// ── The real launch ───────────────────────────────────────────────────────────
describe.skipIf(!hasScreen || !process.env.SENTINEL_DIR)('spawnSession on a take', () => {
  const bot = `test-take-spawn-${process.pid}`
  const run = () => runDirFor(bot)
  let pid: number | null
  const config = (extra = {}) => ({ token: 't', label: 'Test Take', project: own, ...extra })
  const target = (): Taken => ({ sessionId: ORIGINAL, name: 'architecture', cwd: desk, transcriptPath: transcript(ORIGINAL, desk, [said(NOW, 'hi')]), permissionMode: 'plan', at: NOW })
  const OWN_PIN = JSON.stringify({ session_id: OWN, transcript_path: '/own/t.jsonl', cwd: own, source: 'resume', at: 'x' }) + '\n'

  beforeEach(() => {
    pid = null
    writeFileSync(join(root, 'fake-claude'), `#!/bin/bash\n${recordAndStay(root)}`, { mode: 0o755 })
    process.env.SENTINEL_CLAUDE_BIN = join(root, 'fake-claude')
    mkdirSync(run(), { recursive: true })
    writeFileSync(join(run(), 'session.json'), OWN_PIN)
  })
  afterEach(() => {
    quitAndKill(`claude-${bot}`, pid)
    delete process.env.SENTINEL_CLAUDE_BIN
    rmSync(run(), { recursive: true, force: true })
  })

  test('forks the original in its folder with the stricter permissions; a second wake resumes the copy without the flag', async () => {
    takeOnDisk(bot, target())
    const launched = await spawnSession(bot, config(), undefined, { claudeDir })
    pid = launched?.pid ?? null
    expect(launched?.resume).toBe('pinned')
    const args = await recordedArgs(root)
    expect(args).toEqual(expect.arrayContaining(['--resume', ORIGINAL, '--fork-session', '--permission-mode', 'plan']))
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args).not.toContain('--continue')
    expect(readFileSync(join(runDirFor(bot), 'taken.json'), 'utf8')).toContain(ORIGINAL)
    quitAndKill(`claude-${bot}`, pid)
    rmSync(join(root, 'args'), { force: true }); rmSync(join(root, 'done'), { force: true })

    // The hook wrote the copy's pin.
    const copyPath = transcript(COPY, desk, [said(NOW, 'copy')])
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: COPY, transcript_path: copyPath, cwd: desk, source: 'fork' }))
    const again = await spawnSession(bot, config({ permission_mode: 'auto' }), undefined, { claudeDir })
    pid = again?.pid ?? null
    const second = await recordedArgs(root)
    expect(second).toEqual(expect.arrayContaining(['--resume', COPY, '--permission-mode', 'plan']))
    expect(second).not.toContain('--fork-session')
  })

  test('a bot whose own mode is stricter keeps it', async () => {
    takeOnDisk(bot, { ...target(), permissionMode: 'bypass' })
    const launched = await spawnSession(bot, config({ permission_mode: 'acceptEdits' }), undefined, { claudeDir })
    pid = launched?.pid ?? null
    expect(await recordedArgs(root)).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits']))
  })

  test('a copy that does not come up returns the bot and starts no other conversation', async () => {
    writeFileSync(join(root, 'fake-claude'), '#!/bin/bash\nexit 1\n', { mode: 0o755 })
    takeOnDisk(bot, target())
    expect(await spawnSession(bot, config(), undefined, { claudeDir })).toBeNull()
    expect(readTaken(bot)).toBeNull()
    expect(readFileSync(join(run(), 'session.json'), 'utf8')).toBe(OWN_PIN)
    expect(consumeTakeLost(bot)).toMatchObject({ name: 'architecture' })
  }, 30_000)
})
