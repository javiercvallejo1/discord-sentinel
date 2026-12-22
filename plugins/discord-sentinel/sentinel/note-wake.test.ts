// A sleeping bot woken by a note.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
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
  applyRegistry,
  adoptSession,
  handleWake,
  forgetDmChannels,
  markLaunched,
  monitorTick,
  newBotState,
  type Note,
  readNotes,
  nextRepeat,
  quitScreen,
  renderMessage,
  runDirFor,
  wakeFromPayload,
} from './sentinel.ts'
import {
  noteId,
  noteOf,
  putNote,
  turnRecord,
  HOUSEKEEPING,
  compactionRecords,
  writeRecords,
  UUID,
  mode,
  logsSince,
  tick,
} from './test-helpers.ts'

// Discord and the launch are fakes; the session is a real `sleep` named in the lock.
describe.skipIf(!process.env.SENTINEL_DIR)('v23 note wake', () => {
  const name = `test-notewake-${process.pid}`
  const OWNER = '100000000000000001'
  const CHANNEL = '200000000000000002'
  const run = () => runDirFor(name)
  const lock = () => join(process.env.SENTINEL_DIR!, 'locks', `${name}.lock`)
  const channelFile = () => join(run(), 'dm-channel')
  const since = logsSince(() => join(process.env.SENTINEL_DIR!, 'logs'))
  let events: string[]
  let sent: string[]
  let spawned: any[]
  let lookups: Array<{ resolve: (id: string | null) => void; reject: (err: Error) => void }>
  let pids: number[]
  let comesUp: boolean
  let owner: string
  let dir: string
  let state: ReturnType<typeof newBotState>

  const startSession = () => {
    const child = Bun.spawn(['sleep', '30'])
    pids.push(child.pid)
    writeFileSync(lock(), `${child.pid}\n`)
    return child.pid
  }
  const io = {
    listScreenIds: () => [`1.claude-${name}`],
    captureScreen: () => '',
    notify: async (message: string) => { sent.push(message); events.push('notify') },
    connect: async (_: string, s: any) => { events.push('connect'); s.status = 'idle' },
    isRegistered: () => true,
    ownerId: () => owner,
    openDm: () => new Promise<string | null>((resolve, reject) => { lookups.push({ resolve, reject }) }),
    disconnect: async (_: string, s: any) => { events.push(`disconnect:${s.status}`) },
    spawn: async (_: string, __: unknown, wake: unknown) => {
      events.push('spawn')
      spawned.push(wake)
      return comesUp ? { pid: startSession(), resume: 'fresh' as const } : null
    },
  }
  const dmIo = { ...io, reply: async () => {} }
  const dm = { channel_id: CHANNEL, id: '2', author: { id: OWNER, username: 'owner' }, content: 'hello', attachments: [] }
  const tick = () => monitorTick(name, state, io)
  const settle = () => new Promise(r => setTimeout(r, 0))
  const left = () => readNotes(name).notes.map(n => n.id)
  const knowChannel = () => { mkdirSync(run(), { recursive: true }); writeFileSync(channelFile(), `${CHANNEL}\n`) }
  const due = (n: number, extra: Partial<Note> = {}) => putNote(run(), noteOf(n, { due: 1000 + n, ...extra }))
  const msg = (key: string, vars: Record<string, string> = {}) => renderMessage(key, { label: 'W', ...vars })
  /** A file a hook leaves during the session. Its time is the clock's: the file system's own may run a little behind, before the launch. */
  const signal = (file: string, content = '') => {
    writeFileSync(join(run(), file), content)
    const at = new Date()
    utimesSync(join(run(), file), at, at)
  }
  const ready = () => signal('ready')
  const turnEnds = () => signal('turn-ended')
  /** As the StopFailure hook leaves it: the two files with one time. */
  const turnFails = () => {
    writeFileSync(join(run(), 'failure.json'), '{"error_type":"server_error"}')
    turnEnds()
    const at = new Date()
    utimesSync(join(run(), 'failure.json'), at, at)
    utimesSync(join(run(), 'turn-ended'), at, at)
  }
  const die = () => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch {} } rmSync(lock(), { force: true }) }
  /** As if that much time had passed since the last note wake and its failure. */
  const later = (ms: number) => {
    state.noteWakes = (state.noteWakes ?? []).map(at => at - ms)
    if (state.noteRetryAt !== undefined) state.noteRetryAt -= ms
  }
  /** Past the 15 minutes that follow a wake that did not get through. */
  const spaced = () => later(901_000)

  beforeEach(() => {
    rmSync(run(), { recursive: true, force: true })
    rmSync(lock(), { force: true })
    mkdirSync(dirname(lock()), { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'sentinel-notewake-'))
    events = []; sent = []; spawned = []; lookups = []; pids = []; comesUp = true; owner = OWNER
    state = newBotState({ token: 't', label: 'W', project: join(dir, 'project') })
  })
  afterEach(() => {
    die()
    quitScreen(`claude-${name}`)
    rmSync(run(), { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  test('v242b a repeating note wakes a sleeping bot and is then due at its next time', async () => {
    knowChannel()
    due(1, { every: 'day 08:00' })
    await tick()
    expect(spawned).toHaveLength(1)
    await tick()
    ready()
    turnEnds()
    await tick()
    expect(readNotes(name).notes.map(n => n.due)).toEqual([nextRepeat('day 08:00', Date.now())])
    die()
    await tick()
    later(2 * 3_600_000)
    await tick()
    expect([spawned.length, left()]).toEqual([1, [noteId(1)]])
  })

  test('v242b a repeating note whose wakes keep failing is kept, and the owner told', async () => {
    knowChannel()
    due(1, { every: 'weekday 08:00' })
    for (let attempt = 0; attempt < 3; attempt++) {
      await tick()
      die()
      await tick()
      spaced()
    }
    expect(spawned).toHaveLength(3)
    expect(sent.filter(m => m.includes('did not get through a repeating note'))).toHaveLength(1)
    expect(readdirSync(join(run(), 'notes'))).toEqual([`${noteId(1)}.json`])
    expect(readNotes(name).notes[0].due).toBe(nextRepeat('weekday 08:00', Date.now()))
  })

  test('a DM that arrives while the channel is being looked up wakes the bot, and only that', async () => {
    due(1)
    await tick()
    await tick()
    expect([lookups.length, spawned.length, state.status]).toEqual([1, 0, 'idle'])
    await handleWake(name, state, dm, dmIo)
    lookups[0].resolve(CHANNEL)
    await settle()
    await tick()
    await tick()
    expect(spawned).toEqual([wakeFromPayload(dm)])
    expect(left()).toEqual([noteId(1)])
  })

  test('a DM during the notice or the launch of a note wake starts nothing more', async () => {
    knowChannel()
    due(1)
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const ticking = monitorTick(name, state, { ...io, notify: async () => { await held } })
    await settle()
    expect(state.status).toBe('spawning')
    await handleWake(name, state, dm, dmIo)
    expect(spawned).toHaveLength(0)
    release()
    await ticking
    await handleWake(name, state, dm, dmIo)
    expect(spawned).toHaveLength(1)
    expect(spawned[0].kind).toBe('notes')
  })

  test('looks the channel up outside a wake, remembers it, and wakes on a later tick', async () => {
    due(1)
    await tick()
    expect([lookups.length, spawned.length, state.status, sent.length]).toEqual([1, 0, 'idle', 0])
    lookups[0].resolve(CHANNEL)
    await settle()
    expect(readFileSync(channelFile(), 'utf8')).toBe(`${CHANNEL}\n`)
    expect(mode(channelFile())).toBe(0o600)
    expect(spawned).toHaveLength(0)
    await tick()
    expect(spawned).toEqual([{ kind: 'notes', chatId: CHANNEL, notes: [noteOf(1, { due: 1001 })] }])
    expect(sent).toEqual([msg('note_wake', { what: 'a note left on this computer' })])
    expect(events).toEqual(['notify', 'disconnect:spawning', 'spawn'])
    expect(state).toMatchObject({ status: 'active', pendingWake: spawned[0], expectReady: true })
    expect(state.lastWakeAt).toBeUndefined()
  })

  test('says a failing lookup once in ten minutes and tries again after a minute', async () => {
    due(1)
    since.mark()
    const fail = async () => { await tick(); lookups.at(-1)!.reject(new Error('offline')); await settle() }
    await fail()
    await tick()
    expect(lookups).toHaveLength(1)
    state.dmLookupFailedAt! -= 61_000
    await fail()
    expect(lookups).toHaveLength(2)
    expect(since.read().split(`[${name}] Could not look up`).length - 1).toBe(1)
    state.dmLookupFailedAt! -= 61_000
    state.dmLookupLoggedAt! -= 10 * 60_000
    await tick()
    lookups.at(-1)!.resolve(null)  // an answer with no channel is a failure too
    await settle()
    expect(since.read().split(`[${name}] Could not look up`).length - 1).toBe(2)
    expect(spawned).toHaveLength(0)
  })

  test('takes no notice of a channel file that is not an id', async () => {
    mkdirSync(run(), { recursive: true })
    writeFileSync(channelFile(), '123\n')
    due(1)
    await tick()
    expect([lookups.length, spawned.length]).toEqual([1, 0])
  })

  test('does nothing for a note that is not due, with no owner, or for a removed bot', async () => {
    knowChannel()
    due(1, { due: Date.now() + 3_600_000 })
    await tick()
    due(2)
    owner = ''
    await tick()
    owner = OWNER
    await monitorTick(name, state, { ...io, isRegistered: () => false })
    state.status = 'errored'
    await tick()
    expect([spawned.length, lookups.length, sent.length]).toEqual([0, 0, 0])
  })

  test('hands over the ten soonest, and deletes them only once a turn has ended cleanly', async () => {
    knowChannel()
    for (let n = 12; n >= 1; n--) due(n)
    await tick()
    expect(spawned[0].notes.map((n: Note) => n.id)).toEqual(Array.from({ length: 10 }, (_, i) => noteId(i + 1)))
    expect(sent).toEqual([msg('note_wake', { what: '10 notes' })])
    await tick()
    expect(left()).toHaveLength(12)
    ready()
    await tick()
    expect(left()).toHaveLength(12)
    turnEnds()
    await tick()
    expect(left()).toEqual([noteId(11), noteId(12)])
  })

  const carried = () => spawned[0].notes.map((n: Note) => n.id)

  test('carries notes in order while their texts add up to 6000 code points at most', async () => {
    knowChannel()
    for (const [n, length] of [[1, 2000], [2, 2000], [3, 2000], [4, 500]]) due(n, { text: '😀'.repeat(length) })
    await tick()
    expect(carried()).toEqual([noteId(1), noteId(2), noteId(3)])
    ready()
    turnEnds()
    await tick()
    expect(left()).toEqual([noteId(4)])
  })

  test('stops at the first note that would pass the total, so none overtakes it', async () => {
    knowChannel()
    for (const [n, length] of [[1, 2000], [2, 2000], [3, 1999], [4, 2], [5, 1]]) due(n, { text: 'a'.repeat(length) })
    await tick()
    expect(carried()).toEqual([noteId(1), noteId(2), noteId(3)])
  })

  test('carries a single note of the longest length', async () => {
    knowChannel()
    due(1, { text: 'a'.repeat(2000) })
    await tick()
    expect(carried()).toEqual([noteId(1)])
  })

  test('keeps the notes of a launch that brings no session up, and sets them aside after three', async () => {
    knowChannel()
    comesUp = false
    due(1, { from: 'bot' })
    const what = { what: 'a follow-up it set' }
    await tick()
    expect(sent).toEqual([msg('note_wake', what), msg('note_wake_lost', what)])
    expect([state.status, left().length, events.at(-1)]).toEqual(['idle', 1, 'connect'])
    await tick()  // not within a minute of the last one
    expect(spawned).toHaveLength(1)
    spaced(); await tick()
    spaced(); sent = []; await tick()
    expect(sent).toEqual([msg('note_wake', what), msg('note_given_up', { name: `${noteId(1)}.json.failed` })])
    expect(readdirSync(join(run(), 'notes'))).toEqual([`${noteId(1)}.json.failed`])
    spaced(); await tick()
    expect(spawned).toHaveLength(3)
  })

  test('counts a session that dies before it is ready, and says the note is not lost', async () => {
    knowChannel()
    due(1)
    await tick()
    state.expectReady = false  // past the two minutes: only the pending wake reports it
    die()
    sent = []
    await tick()
    expect(sent).toEqual([msg('note_wake_lost', { what: 'a note left on this computer' })])
    expect([state.status, left().length, state.noteAttempts!.get(noteId(1))]).toEqual(['idle', 1, 1])
  })

  const lostMsg = () => msg('note_wake_lost', { what: 'a note left on this computer' })
  /** A note wake whose session is up and ready, with nothing said yet. */
  const delivering = async () => {
    knowChannel()
    due(1)
    await tick()
    ready()
    await tick()
    sent = []
  }
  const attempts = () => state.noteAttempts?.get(noteId(1))

  test('counts a session that was ready and dies before a turn ends', async () => {
    await delivering()
    die()
    await tick()
    expect([sent, left().length, attempts(), state.status]).toEqual([[lostMsg()], 1, 1, 'idle'])
  })

  test('does not take a note in delivery as due', async () => {
    await delivering()
    writeFileSync(join(run(), 'stopped-at'), '')
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, '{}\n')
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    const ago = new Date(Date.now() - 120_000)
    utimesSync(transcript, ago, ago)
    utimesSync(join(run(), 'stopped-at'), ago, ago)
    state.sessionStartedAt = Date.now() - 600_000
    state.noteWakes = []
    since.mark()
    await tick()
    expect(since.read()).not.toContain('Ending session')
    expect([spawned.length, left().length]).toEqual([1, 1])
  })

  test('keeps the notes through a failed turn, and says nothing more than the failure notice', async () => {
    await delivering()
    turnFails()
    await tick()
    expect(left()).toHaveLength(1)
    expect(sent).toEqual([msg('failure_other', { type: 'server_error' })])
    die()
    sent = []
    await tick()
    expect([sent, left().length, attempts()]).toEqual([[], 1, 1])
  })

  test('deletes them when a clean turn follows a failed one', async () => {
    await delivering()
    turnFails()
    await tick()
    expect(left()).toHaveLength(1)
    expect(sent).toEqual([msg('failure_other', { type: 'server_error' })])
    turnEnds()
    const later = new Date(Date.now() + 1000)
    utimesSync(join(run(), 'turn-ended'), later, later)
    await tick()
    expect(left()).toEqual([])
    die()
    sent = []
    await tick()
    expect([sent, attempts()]).toEqual([[], undefined])
  })

  test('lets a failure found only at the death report it', async () => {
    await delivering()
    turnFails()
    die()
    await tick()
    expect([sent, left().length, attempts()]).toEqual([[msg('failure_exited', { type: 'server_error' })], 1, 1])
  })

  test('leaves the trust prompt to report the end it caused', async () => {
    knowChannel()
    due(1)
    await tick()
    sent = []
    const prompted = { ...io, captureScreen: () => 'Quick safety check\nYes, I trust this folder' }
    for (let i = 0; i < 6; i++) await monitorTick(name, state, prompted)
    expect(sent).toEqual([msg('trust_prompt', { project: join(dir, 'project') })])
    expect([left().length, attempts()]).toEqual([1, 1])
  })

  test('does not report twice an end whose notice went out while the kill had to wait', async () => {
    await delivering()
    signal('failure.json', '{"error_type":"authentication_failed"}')
    await monitorTick(name, state, { ...io, listScreenIds: () => null })
    expect(sent).toHaveLength(1)
    die()
    sent = []
    await tick()
    expect(sent.filter(m => m === lostMsg())).toEqual([])
    expect([left().length, attempts()]).toEqual([1, 1])
  })

  test('says so when the owner ends the session before a turn is over', async () => {
    await delivering()
    signal('sleep')
    await tick()
    await tick()
    expect([sent, left().length, attempts()]).toEqual([[lostMsg()], 1, 1])
  })

  test('has them pending again after a daemon restart, for an adopted session once it is idle', async () => {
    await delivering()
    state = newBotState(state.config)  // the new daemon remembers nothing
    adoptSession(name, state)
    state.sessionStartedAt = Date.now() - 600_000
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, '{}\n')
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    const ago = new Date(Date.now() - 120_000)
    utimesSync(transcript, ago, ago)
    writeFileSync(join(run(), 'stopped-at'), '')
    utimesSync(join(run(), 'stopped-at'), ago, ago)
    since.mark()
    await tick()
    expect(since.read()).toContain(`[${name}] Ending session: note`)
    expect(left()).toHaveLength(1)
  })

  test('ends for a note a session whose conversation got only housekeeping after the last turn', async () => {
    startSession()
    knowChannel()
    due(1)
    state.status = 'active'
    state.sessionStartedAt = Date.now() - 600_000
    const ago = new Date(Date.now() - 120_000)
    const transcript = join(dir, 't.jsonl')
    writeRecords(transcript, [turnRecord(ago.getTime()), ...HOUSEKEEPING])  // written now
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    writeFileSync(join(run(), 'stopped-at'), '')
    utimesSync(join(run(), 'stopped-at'), ago, ago)
    since.mark()
    await tick()
    expect(since.read()).toContain(`[${name}] Ending session: note`)
  })

  /** An awake session past its last stop two minutes ago, whose conversation is these lines, written now. */
  const awakeWith = (lines: (ago: number) => string[]) => {
    startSession()
    knowChannel()
    due(1)
    state.status = 'active'
    state.sessionStartedAt = Date.now() - 600_000
    const ago = new Date(Date.now() - 120_000)
    const transcript = join(dir, 't.jsonl')
    writeRecords(transcript, lines(ago.getTime()))
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    writeFileSync(join(run(), 'stopped-at'), '')
    utimesSync(join(run(), 'stopped-at'), ago, ago)
  }

  test('ends for a note a session whose idle conversation was compacted after the last turn', async () => {
    awakeWith(ago => [turnRecord(ago), ...compactionRecords(ago + 60_000), ...HOUSEKEEPING])
    since.mark()
    await tick()
    expect(since.read()).toContain(`[${name}] Ending session: note`)
  })

  test('does not end for a note a session whose turn began after the stop, though a compaction followed', async () => {
    awakeWith(ago => [turnRecord(ago), turnRecord(ago + 10_000, { type: 'user' }), ...compactionRecords(ago + 60_000)])
    since.mark()
    await tick()
    expect(since.read()).not.toContain(`[${name}] Ending session: note`)
  })

  test('launches a failed pinned resume once more with the same notes, as one attempt', async () => {
    knowChannel()
    due(1)
    await monitorTick(name, state, { ...io, spawn: async (...a: [string, unknown, unknown]) => ({ ...(await io.spawn(...a))!, resume: 'pinned' as const }) })
    die()
    comesUp = false
    sent = []
    await tick()
    expect(spawned).toHaveLength(2)
    expect(spawned[1]).toEqual(spawned[0])
    expect(sent).toEqual([msg('note_wake_lost', { what: 'a note left on this computer' })])
    expect([left().length, state.noteAttempts!.get(noteId(1))]).toEqual([1, 1])
  })

  test('holds notes back at six wakes an hour or 24 a day, and says so once an hour', async () => {
    knowChannel()
    due(1)
    const ago = (ms: number, n: number) => Array.from({ length: n }, () => Date.now() - ms)
    for (const starts of [ago(10 * 60_000, 6), ago(2 * 3_600_000, 24)]) {
      state.noteWakes = starts
      state.notesHeldAt = undefined
      sent = []
      await tick()
      await tick()
      expect([sent, spawned.length, left().length]).toEqual([[msg('notes_held')], 0, 1])
      state.notesHeldAt! -= 3_600_000
      await tick()
      expect(sent).toHaveLength(2)
    }
    state.noteWakes = ago(1000, 1)  // only too soon: nothing to say
    sent = []
    await tick()
    expect([sent.length, spawned.length]).toEqual([0, 0])
    state.noteWakes = [...ago(2 * 3_600_000, 23), ...ago(25 * 3_600_000, 5)]
    await tick()
    expect(spawned).toHaveLength(1)
  })

  test('waits 15 minutes after a wake that did not get through', async () => {
    knowChannel()
    comesUp = false
    due(1)
    await tick()
    later(61_000)
    await tick()
    later(830_000)  // 891 s in all
    await tick()
    expect(spawned).toHaveLength(1)
    later(10_000)
    await tick()
    expect(spawned).toHaveLength(2)
  })

  test('counts those 15 minutes from the end of a session that ran for longer', async () => {
    await delivering()
    later(3_000_000)
    die()
    await tick()
    await tick()
    expect(spawned).toHaveLength(1)
    spaced()
    await tick()
    expect(spawned).toHaveLength(2)
  })

  test('is back to a minute once a wake gets through', async () => {
    knowChannel()
    comesUp = false
    due(1)
    await tick()
    spaced()
    comesUp = true
    await tick()
    ready()
    turnEnds()
    await tick()
    expect(left()).toEqual([])
    die()
    await tick()
    due(2)
    later(61_000)
    await tick()
    expect(spawned).toHaveLength(3)
  })

  test('does not end an awake session for a note within those 15 minutes', async () => {
    knowChannel()
    idleSession()
    due(1)
    state.noteRetryAt = Date.now() + 1000
    since.mark()
    await tick()
    expect(since.read()).not.toContain('Ending session')
    state.noteRetryAt = Date.now()
    await tick()
    expect(since.read()).toContain(`[${name}] Ending session: note`)
  })

  test('is not held by the DM wake cooldown, and a DM wake does not count', async () => {
    await handleWake(name, state, dm, dmIo)
    expect(state.noteWakes ?? []).toEqual([])
    expect(readFileSync(channelFile(), 'utf8')).toBe(`${CHANNEL}\n`)
    expect(mode(channelFile())).toBe(0o600)
    die()
    state.status = 'idle'
    state.pendingWake = undefined
    due(1)
    await tick()
    expect(spawned.at(-1).kind).toBe('notes')
  })

  /** A ready session, idle for two minutes. */
  const idleSession = () => {
    startSession()
    mkdirSync(run(), { recursive: true })
    markLaunched(state, Date.now() - 600_000, 'fresh', { chatId: CHANNEL, messageId: '2', author: 'o', content: 'c', attachmentCount: 0 })
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, '{}\n')
    writeFileSync(join(run(), 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
    const ago = new Date(Date.now() - 120_000)
    utimesSync(transcript, ago, ago)
    ready()
    writeFileSync(join(run(), 'stopped-at'), '')
    utimesSync(join(run(), 'stopped-at'), ago, ago)
  }

  test('ends an idle session for a due note without a word, then wakes it with the note', async () => {
    knowChannel()
    idleSession()
    due(1)
    since.mark()
    await tick()
    expect(since.read()).toContain(`[${name}] Ending session: note`)
    expect([sent.length, state.pendingWake, existsSync(lock()), spawned.length]).toEqual([0, undefined, false, 0])
    await tick()
    expect([state.status, spawned.length, sent.length]).toEqual(['idle', 0, 0])
    await tick()
    expect(spawned[0].kind).toBe('notes')
  })

  test('leaves a session alone while it has something in flight, or no wake could follow', async () => {
    idleSession()
    due(1)
    since.mark()
    await tick()  // the channel is not known: only looked up
    expect([lookups.length, existsSync(lock())]).toEqual([1, true])
    knowChannel()
    state.noteWakes = [Date.now()]
    await tick()
    state.noteWakes = []
    rmSync(join(run(), 'stopped-at'))  // background tasks
    await tick()
    expect(since.read()).not.toContain('Ending session')
    expect(existsSync(lock())).toBe(true)
  })

  test('logs each file that is not a note once', async () => {
    mkdirSync(join(run(), 'notes'), { recursive: true })
    writeFileSync(join(run(), 'notes', 'stray.txt'), '')
    since.mark()
    await tick()
    await tick()
    expect(since.read().split(`[${name}] Ignoring stray.txt in notes: not a note file name`).length - 1).toBe(1)
  })

  test('forgets the channel when the owner or the bot token changes', async () => {
    const other = `${name}-b`
    const record = join(process.env.SENTINEL_DIR!, '.owner')
    const before = existsSync(record) ? readFileSync(record, 'utf8') : null
    const home = process.env.SENTINEL_DIR!
    try {
      knowChannel()
      state.config = { token: 'old', label: 'W' }
      await applyRegistry({ [name]: { token: 'new', label: 'W' } }, new Map([[name, state]]),
        { stopMonitor: () => {}, disconnect: async () => {}, connectAndMonitor: async () => {} })
      expect(existsSync(channelFile())).toBe(false)
      knowChannel()
      writeFileSync(record, `${OWNER}\n`)
      forgetDmChannels([name, other], OWNER)
      expect(existsSync(channelFile())).toBe(true)
      forgetDmChannels([name, other], '100000000000000009')
      expect(existsSync(channelFile())).toBe(false)
    } finally {
      if (before === null) rmSync(record, { force: true })
      else writeFileSync(join(home, '.owner'), before)
    }
  })
})
