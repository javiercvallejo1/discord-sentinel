// Notes to an awake bot, typed lines and repeating notes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { dirname, join } from 'path'
import {
  adoptSession,
  buildBotSettings,
  monitorTick,
  newBotState,
  buildNotesWakeFile,
  NOTE_WAKE_PROMPT,
  notesList,
  readNotes,
  NOTE_LINE,
  noteLineTyped,
  dialogOpen,
  nextRepeat,
  typeLine,
  renderMessage,
  runDirFor,
  wakingBot,
} from './sentinel.ts'
import {
  noteOf,
  putNote,
  asSessionHook,
  hasJq,
  mode,
  t0,
  minute,
  tick,
  pinConversation,
} from './test-helpers.ts'

describe('v242 decideTick: typing a due note', () => {
  const busy = { noteDue: true, noteByTyping: true, typeNote: true, readyAt: t0, transcriptMtime: t0 + 5 * minute, now: t0 + 5 * minute }
  const idle = { ...busy, stoppedAt: t0 + 5 * minute, now: t0 + 6 * minute }

  test('types into a ready session, busy or idle', () => {
    expect(tick(busy)).toEqual({ type: 'note' })
    expect(tick(idle)).toEqual({ type: 'note' })
    expect(tick({ ...busy, screen: 'rate-limit', autoRecoverRateLimit: false })).toEqual({})
  })

  test('not when it must not', () => {
    expect(tick({ ...busy, noteDue: false })).toEqual({})
    expect(tick({ ...busy, typeNote: false })).toEqual({})
    expect(tick({ ...busy, readyAt: undefined, expectReady: false })).toEqual({})
    expect(tick({ ...busy, settingsAt: t0 })).toEqual({})
    expect(tick({ ...busy, failure: { type: 'server_error', at: t0 + minute }, failureHandledAt: t0 + minute })).toEqual({})
  })

  test('a kill that is due comes first', () => {
    expect(tick({ ...busy, sleepRequested: true })).toEqual({ kill: 'sleep' })
    expect(tick({ ...idle, idleTimeoutMinutes: 0.5 })).toEqual({ kill: 'idle' })
    expect(tick({ ...busy, screen: 'trust-prompt' }).kill).toBe('trust-prompt')
  })

  test('the old restart is for a note that cannot be typed, and only when idle', () => {
    expect(tick({ ...idle, noteByTyping: false, typeNote: false })).toEqual({ kill: 'note' })
    expect(tick({ ...idle, noteByTyping: false })).toEqual({ kill: 'note' })
    expect(tick({ ...busy, noteByTyping: false })).toEqual({ type: 'note' })
  })
})

describe('v242 the typed line on the screen', () => {
  const box = (input: string) => `⏺ some work\n────────\n${input}\n────────\n  ⏵⏵ bypass permissions on\n`
  const empty = box('\ufffd\u00a0Try "fix the tests"')
  const ok = (after: string, before = empty) => noteLineTyped(before, after, NOTE_LINE)

  test('is in the input box when it follows the prompt mark alone', () => {
    for (const mark of ['\ufffd\u00a0', '❯\u00a0', '> ', '\ufffd\ufffd', '\u00e2\u00a0']) expect(ok(box(`${mark}${NOTE_LINE}   `))).toBe(true)
  })

  test('is not, when anything else is there', () => {
    expect(NOTE_LINE).toBe('[discord-sentinel] A note is due.')
    expect(ok(empty)).toBe(false)
    expect(ok(box('❯\u00a0half a sentence' + NOTE_LINE))).toBe(false)
    expect(ok(box(`❯\u00a0${NOTE_LINE} and more`))).toBe(false)
    expect(ok(box(`❯\u00a0${NOTE_LINE.slice(0, -4)}`))).toBe(false)
    expect(ok('Do you want to proceed?\n❯ 1. Yes\n  2. No\n')).toBe(false)
  })

  test('an earlier delivery still on the screen is not this one', () => {
    const history = `> ${NOTE_LINE}\n⏺ done\n`
    const dialog = `${history}Do you want to proceed?\n❯ 1. Yes\n`
    expect(ok(dialog, history)).toBe(false)
    expect(ok(history + box(`❯\u00a0${NOTE_LINE}`), history + empty)).toBe(true)
  })

  const typing = (opts: { flags?: string; before?: string | null; after?: string | null; fail?: boolean } = {}) => {
    const sent: string[] = []
    const captures = [opts.before === undefined ? empty : opts.before, opts.after === undefined ? box(`❯\u00a0${NOTE_LINE}`) : opts.after]
    return typeLine('7.claude-test-x', NOTE_LINE, {
      list: () => `There is a screen on:\n\t7.claude-test-x\t(${opts.flags ?? 'Detached'})\n1 Socket in /x.\n`,
      capture: async () => captures.shift() ?? null,
      stuff: (_, text) => { if (opts.fail && text === NOTE_LINE) throw new Error('refused'); sent.push(text) },
      settle: async () => {},
    }).then(result => ({ result, sent }))
  }

  test('presses Enter only after seeing it, and otherwise clears the box', async () => {
    expect(await typing()).toEqual({ result: 'sent', sent: [NOTE_LINE, '\r'] })
    for (const after of [empty, null, 'Do you want to proceed?\n❯ 1. Yes\n']) {
      expect(await typing({ after })).toEqual({ result: 'not-now', sent: [NOTE_LINE, '\u0015'] })
    }
    expect(await typing({ fail: true })).toEqual({ result: 'not-now', sent: ['\u0015'] })
  })

  const permission = ' Do you want to proceed?\n ❯ 1. Yes\n   4. No\n tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel\n'
  const question = ' Which one?\n ❯ 1. Red\n   3. Type something else\n\n  ↑/↓ to navigate · enter to select · esc to cancel\n'
  // Typing opens a message box under a permission dialog: the line is there, and Enter would send it.
  const boxUnder = `${permission}  Send or clear your message to answer · ctrl+s to stash\no\u00a0${NOTE_LINE}\n`
  const quoted = `⏺ press esc to cancel, and reply to answer\n⏺ one\n⏺ two\n⏺ three\n⏺ four\n⏺ five\n${empty}`

  test('v242c types nothing while a dialog is open', async () => {
    for (const before of [permission, question, `${permission}\n\n  \n`]) {
      expect(dialogOpen(before)).toBe(true)
      expect(await typing({ before })).toEqual({ result: 'not-now', sent: [] })
    }
  })

  test('v242c no Enter when the screen turns out to hold a dialog', async () => {
    expect(noteLineTyped(permission, boxUnder, NOTE_LINE)).toBe(true)  // The line alone looks fine
    for (const after of [boxUnder, `Send or clear your message to answer\no\u00a0${NOTE_LINE}\n`, `  esc to cancel\no\u00a0${NOTE_LINE}\n`]) {
      expect(await typing({ after })).toEqual({ result: 'not-now', sent: [NOTE_LINE, '\u0015'] })
    }
  })

  test('v242c the words further up in the conversation do not hold it back', async () => {
    const after = quoted.replace('Try "fix the tests"', NOTE_LINE)
    expect(dialogOpen(quoted)).toBe(false)
    expect(await typing({ before: quoted, after })).toEqual({ result: 'sent', sent: [NOTE_LINE, '\r'] })
  })

  test('v242c conversation text with "to answer" above the input box does not hold it back', async () => {
    const before = `⏺ I was not able to answer that yet.\n${empty}`
    const after = before.replace('Try "fix the tests"', NOTE_LINE)
    expect(await typing({ before, after })).toEqual({ result: 'sent', sent: [NOTE_LINE, '\r'] })
  })

  test('v26 knows a panel by its footer "esc to close"', async () => {
    const panel = ' Goal\n   invented goal\n\n  esc to close\n'
    expect(dialogOpen(panel)).toBe(true)
    expect(await typing({ before: panel })).toEqual({ result: 'not-now', sent: [] })
    expect(await typing({ after: `  esc to close\no\u00a0${NOTE_LINE}\n` })).toEqual({ result: 'not-now', sent: [NOTE_LINE, '\u0015'] })
    expect(dialogOpen(`⏺ press esc to close it\n⏺ one\n⏺ two\n⏺ three\n⏺ four\n${empty}`)).toBe(false)
  })

  test('types nothing into an attached screen, an unreadable one, or a known prompt', async () => {
    for (const opts of [{ flags: 'Attached' }, { flags: 'Multi, attached' }, { before: null },
      { before: "You've hit your limit\n /rate-limit-options" }]) {
      expect(await typing(opts)).toEqual({ result: 'not-now', sent: [] })
    }
    expect((await typing({ flags: 'Multi, detached' })).result).toBe('sent')
  })
})

// The session is a real `sleep` named in the lock; the typing and Discord are fakes.
describe.skipIf(!process.env.SENTINEL_DIR)('v242 a note for an awake bot', () => {
  const name = `test-typed-${process.pid}`
  const OWNER = '100000000000000001'
  const CHANNEL = '200000000000000002'
  const run = () => runDirFor(name)
  const lock = () => join(process.env.SENTINEL_DIR!, 'locks', `${name}.lock`)
  const msg = (key: string, vars: Record<string, string> = {}) => renderMessage(key, { label: 'W', ...vars })
  let sent: string[]
  let typed: Array<[string, string]>
  let answer: 'sent' | 'not-now'
  let pid: number
  let transcript: string
  let state: ReturnType<typeof newBotState>
  const io = {
    listScreenIds: () => [`1.claude-${name}`],
    captureScreen: () => '',
    notify: async (message: string) => { sent.push(message) },
    connect: async (_: string, s: any) => { s.status = 'idle' },
    isRegistered: () => true,
    ownerId: () => OWNER,
    disconnect: async () => {},
    spawn: async () => null,
    typeLine: async (id: string, line: string) => { typed.push([id, line]); return answer },
  }
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) await monitorTick(name, state, io) }
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000)
  const stamp = (path: string, seconds: number) => utimesSync(path, ago(seconds), ago(seconds))
  const signal = (file: string, seconds: number, content = '') => {
    writeFileSync(join(run(), file), content)
    stamp(join(run(), file), seconds)
  }
  const record = (seconds: number) => {
    appendFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: ago(seconds).toISOString() }) + '\n')
    stamp(transcript, seconds)
  }
  const turnOver = (seconds: number) => {
    record(seconds)
    signal('turn-ended', seconds)
    signal('stopped-at', seconds)
  }
  const busy = () => { rmSync(join(run(), 'stopped-at'), { force: true }); record(0) }
  /** What the prompt hook does with note.txt, `seconds` ago. */
  const receipt = (seconds: number) => {
    renameSync(join(run(), 'note.txt'), join(run(), 'note.taken'))
    stamp(join(run(), 'note.taken'), seconds)
  }
  const left = () => readNotes(name).notes.length
  const note = () => noteOf(1, { due: 1000 })
  /** As if that much time had passed. */
  const later = (ms: number) => {
    if (state.typedNote) state.typedNote.at -= ms
    if (state.noteTypeRetryAt !== undefined) state.noteTypeRetryAt -= ms
    if (state.noteTypeBlockedSince !== undefined) state.noteTypeBlockedSince -= ms
    if (state.noteRetryAt !== undefined) state.noteRetryAt -= ms
    for (const [id, at] of state.noteByKill ?? []) state.noteByKill!.set(id, at - ms)
    state.noteWakes = state.noteWakes?.map(at => at - ms)
  }

  beforeEach(() => {
    rmSync(run(), { recursive: true, force: true })
    mkdirSync(dirname(lock()), { recursive: true })
    sent = []; typed = []; answer = 'sent'
    transcript = pinConversation(name)
    writeFileSync(join(run(), 'dm-channel'), `${CHANNEL}\n`)
    const child = Bun.spawn(['sleep', '30'])
    pid = child.pid
    writeFileSync(lock(), `${pid}\n`)
    state = newBotState({ token: 't', label: 'W' })
    state.status = 'active'
    state.sessionStartedAt = Date.now() - 2 * 3_600_000
    signal('ready', 3600)
    turnOver(600)
    putNote(run(), note())
    // As the launch of this session wrote it.
    launchedWith(buildBotSettings({ sentinelDir: process.env.SENTINEL_DIR!, botName: name, approval: false }))
  })
  const launchedWith = (settings: unknown) =>
    writeFileSync(join(run(), 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings))
  afterEach(() => {
    try { process.kill(pid, 'SIGKILL') } catch {}
    rmSync(lock(), { force: true })
    rmSync(run(), { recursive: true, force: true })
  })
  const running = () => existsSync(lock())

  const hook = (command: string) => ({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] } })
  for (const [what, settings] of [
    ['without the prompt hook, as before 2.3.0', { hooks: { SessionStart: [{ hooks: [{ command: "'/x/bot-hook.sh' session-start 'a'" }] }] } }],
    ['with another prompt hook only', hook('/x/remember.sh')],
    ['that is missing', null],
    ['that is not JSON', '{"hooks":'],
    ['of another shape', { hooks: { UserPromptSubmit: 'bot-hook.sh' } }],
  ] as const) {
    test(`v243 types nothing with a settings file ${what}, and restarts the session only when idle`, async () => {
      if (settings === null) rmSync(join(run(), 'settings.json'))
      else launchedWith(settings)
      busy()
      await tick(2)
      expect([typed.length, running(), existsSync(join(run(), 'note.txt'))]).toEqual([0, true, false])
      turnOver(61)
      await tick()
      expect([typed.length, running()]).toEqual([0, false])
    })
  }

  test('types the fixed line into a working bot, once, with the note beside it and no notice', async () => {
    busy()
    await tick(3)
    expect(typed).toEqual([[`1.claude-${name}`, NOTE_LINE]])
    expect(readFileSync(join(run(), 'note.txt'), 'utf8')).toBe(buildNotesWakeFile({ kind: 'notes', chatId: CHANNEL, notes: [note()] }))
    expect(mode(join(run(), 'note.txt'))).toBe(0o600)
    expect([sent.length, state.noteWakes?.length, left(), running()]).toEqual([0, 1, 1, true])
    expect(wakingBot(new Map([[name, state]]))).toBe(name)
  })

  test('deletes the note once a turn that had it has ended and the bot is not working', async () => {
    busy()
    await tick()
    signal('turn-ended', 30)  // older than the receipt
    receipt(20)
    await tick(2)
    expect(left()).toBe(1)
    record(0)
    signal('turn-ended', 10)  // newer, but the bot has moved on to another turn
    await tick()
    expect(left()).toBe(1)
    turnOver(2)  // over, but only just
    await tick()
    expect(left()).toBe(1)
    turnOver(6)
    await tick()
    expect([left(), running(), sent.length, state.noteLaunch]).toEqual([0, true, 0, undefined])
    expect(wakingBot(new Map([[name, state]]))).toBeUndefined()
  })

  test('keeps it after a turn that failed, and deletes it after a clean one', async () => {
    await tick()
    receipt(20)
    record(10); signal('turn-ended', 10); signal('stopped-at', 10)
    // As the StopFailure hook leaves it: the failure and turn-ended with one time.
    writeFileSync(join(run(), 'failure.json'), '{"error_type":"server_error"}')
    const failedAt = ago(10)
    for (const file of ['failure.json', 'turn-ended']) utimesSync(join(run(), file), failedAt, failedAt)
    await tick(2)
    expect(left()).toBe(1)
    turnOver(6)
    await tick()
    expect(left()).toBe(0)
  })

  test('with background work open it is delivered and deleted all the same', async () => {
    rmSync(join(run(), 'stopped-at'))
    await tick()
    receipt(20)
    record(10); signal('turn-ended', 10)
    await tick()
    expect([typed.length, left(), running()]).toEqual([1, 0, true])
  })

  test('a session that ends before a turn had it counts as a failed try', async () => {
    for (const taken of [false, true]) {
      writeFileSync(lock(), `${pid}\n`)
      state.status = 'active'; state.sessionStartedAt = Date.now() - 3_600_000; signal('ready', 60)
      sent = []; state.noteRetryAt = undefined; state.noteWakes = []
      await tick()
      if (taken) receipt(1)
      rmSync(lock())
      await tick()
      expect(sent).toEqual([msg('note_wake_lost', { what: 'a note left on this computer' })])
      expect([left(), state.status]).toEqual([1, 'idle'])
      expect(existsSync(join(run(), 'note.txt'))).toBe(false)
    }
    expect(state.noteAttempts?.get(note().id)).toBe(2)
  })

  test('when it cannot type, it tries again after a minute, then restarts the session as before', async () => {
    answer = 'not-now'
    await tick(3)
    expect(typed).toHaveLength(1)
    expect([existsSync(join(run(), 'note.txt')), state.noteAttempts?.size ?? 0, state.noteWakes?.length ?? 0, running()]).toEqual([false, 0, 0, true])
    later(61_000)
    await tick()
    expect([typed.length, running()]).toEqual([2, true])
    later(10 * 60_000)
    busy()
    await tick()
    expect([typed.length, running()]).toEqual([3, true])  // working: no restart, typing goes on
    turnOver(61)
    await tick()
    expect(running()).toBe(false)
  })

  test('with no receipt in a minute it counts a try, and that note goes the old way next', async () => {
    busy()
    await tick()
    later(59_000)
    await tick()
    expect(sent).toEqual([])
    later(2000)
    await tick()
    const what = { what: 'a note left on this computer' }
    expect(sent).toEqual([msg('note_wake_lost', what), msg('note_waiting', what)])
    expect([existsSync(join(run(), 'note.txt')), state.noteAttempts?.get(note().id), left()]).toEqual([false, 1, 1])
    later(16 * 60_000)
    turnOver(61)
    await tick()
    expect([typed.length, running()]).toEqual([1, false])
  })

  /** As while a helper runs: the turn is over, but the session never says it is idle. */
  const helperOpen = () => rmSync(join(run(), 'stopped-at'))
  const loseReceipt = async () => { later(61_000); await tick() }

  test('v26 types again for a session that is never idle, up to the limit of tries', async () => {
    helperOpen()
    await tick()
    for (let tries = 1; tries <= 3; tries++) {
      expect([typed.length, running(), left()]).toEqual([tries, true, 1])
      await loseReceipt()
      later(16 * 60_000)
      await tick()
    }
    expect([typed.length, running(), left()]).toEqual([3, true, 0])
    expect(existsSync(join(run(), 'notes', `${note().id}.json.failed`))).toBe(true)
  })

  test('v26 does not type again within ten minutes of the lost receipt', async () => {
    helperOpen()
    await tick()
    await loseReceipt()
    state.noteRetryAt = undefined  // The spacing of wakes is longer: without it
    later(9 * 60_000)
    await tick()
    expect(typed).toHaveLength(1)
    later(60_000)
    await tick()
    expect(typed).toHaveLength(2)
  })

  test('v26 restarts rather than types again when the session has gone idle', async () => {
    busy()
    await tick()
    await loseReceipt()
    later(16 * 60_000)
    turnOver(30)  // Idle, but not yet for long enough to be ended
    await tick()
    expect([typed.length, running()]).toEqual([1, true])
    turnOver(61)
    await tick()
    expect([typed.length, running()]).toEqual([1, false])
  })

  const waiting = () => sent.filter(m => m === msg('note_waiting', { what: 'a note left on this computer' }))
  const dueAgo = (minutes: number) => putNote(run(), noteOf(1, { due: Date.now() - minutes * 60_000 }))

  test('v26 tells the owner once that a note is waiting, and ends nothing', async () => {
    answer = 'not-now'
    helperOpen()
    dueAgo(29)
    await tick(2)
    expect(sent).toEqual([])
    dueAgo(31)
    await tick(3)
    later(16 * 60_000)
    await tick()
    expect([sent.length, waiting().length, running(), left()]).toEqual([1, 1, true, 1])
    dueAgo(32)  // Due at another time, as a repeating note is
    await tick(2)
    expect(waiting()).toHaveLength(2)
  })

  // One live bot sat like this for a week: a session from before 2.3.0, with a helper open.
  test('v26 tells the owner of a note that a session without the prompt hook can never take', async () => {
    launchedWith({ hooks: { SessionStart: [{ hooks: [{ command: "'/x/bot-hook.sh' session-start 'a'" }] }] } })
    helperOpen()
    dueAgo(31)
    await tick(3)
    expect([typed.length, waiting().length, running(), left()]).toEqual([0, 1, true, 1])
  })

  test('v26 counts the half hour from the start of the session', async () => {
    answer = 'not-now'
    helperOpen()
    state.sessionStartedAt = Date.now() - 29 * 60_000
    signal('ready', 60)
    await tick(2)
    expect(sent).toEqual([])
  })

  test('v26 says nothing of a note on its way', async () => {
    helperOpen()
    await tick(2)
    receipt(1)
    await tick(2)
    expect([typed.length, sent]).toEqual([1, []])
  })

  test('v26 says nothing more when the notes are held for the limit', async () => {
    helperOpen()
    state.noteWakes = Array.from({ length: 6 }, () => Date.now() - 5 * 60_000)
    await tick(2)
    expect(sent).toEqual([msg('notes_held')])
  })

  test('after a daemon restart the note is still there, and is typed once more', async () => {
    await tick()
    receipt(1)
    state = newBotState({ token: 't', label: 'W' })
    adoptSession(name, state)
    utimesSync(lock(), ago(7200), ago(7200))
    state.sessionStartedAt = Date.now() - 7_200_000
    await tick(3)
    expect([typed.length, left(), existsSync(join(run(), 'note.taken'))]).toEqual([2, 1, false])
    receipt(20)
    turnOver(6)
    await tick()
    expect([typed.length, left()]).toEqual([2, 0])
  })

  test('v26 settles a delivered note while a goal loops, and types the next', async () => {
    appendFileSync(transcript, JSON.stringify({ type: 'attachment', timestamp: ago(600).toISOString(), attachment: { type: 'goal_status', met: false, sentinel: true, condition: 'invented goal' } }) + '\n')
    await tick()
    putNote(run(), noteOf(2, { due: 2000 }))
    // Every 20 s a turn ends, and the next one is under way.
    const loop = () => { turnOver(20); record(0) }
    receipt(50); loop()
    await tick(2)
    expect([left(), typed.length]).toEqual([2, 1])  // Ended too soon after the receipt
    state.noteReceiptAt! -= 40_000  // Now long enough before that turn's end
    later(61_000)
    await tick(2)
    expect([left(), typed.length, running()]).toEqual([1, 2, true])
  })

  const daily = () => noteOf(1, { due: 1000, every: 'day 08:00' })
  const stored = () => readNotes(name).notes[0]
  const inAZone = () => expect(stored().due).toBe(nextRepeat('day 08:00', Date.now()))

  test('v242b a delivered repeating note is due again, not deleted', async () => {
    putNote(run(), daily())
    state.noteByKill = new Map()
    await tick()
    receipt(20)
    turnOver(6)
    await tick()
    inAZone()
    expect({ ...stored(), due: 1000 }).toEqual(daily())
    expect([state.noteLaunch, sent.length, state.noteAttempts?.size ?? 0]).toEqual([undefined, 0, 0])
    later(2 * 3_600_000)
    await tick()
    expect(typed).toHaveLength(1)
  })

  test('v242b one cancelled while it was being delivered stays cancelled', async () => {
    putNote(run(), daily())
    await tick()
    receipt(20)
    rmSync(join(run(), 'notes', `${note().id}.json`))
    turnOver(6)
    await tick()
    expect([left(), state.noteLaunch]).toEqual([0, undefined])
  })

  test('v242b one given up after its tries is due again, with its own notice', async () => {
    putNote(run(), daily())
    state.noteAttempts = new Map([[note().id, 2]])
    busy()
    await tick()
    later(61_000)
    await tick()
    const next = nextRepeat('day 08:00', Date.now())
    inAZone()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toStartWith('⚠️ **W** did not get through a repeating note in 3 tries: ')
    expect(sent[0]).toContain(note().text)
    expect(sent[0]).toMatch(/It is due again (today|tomorrow) 08:00, every day\.$/)
    expect(next).toBeGreaterThan(Date.now())
    expect(readdirSync(join(run(), 'notes'))).toEqual([`${note().id}.json`])
    expect([state.noteAttempts.size, state.noteByKill?.size]).toEqual([0, 0])
  })

  // Root writes into a read-only directory.
  test.skipIf(process.getuid?.() === 0)('v242b a rewrite that fails keeps the note and does not deliver it again before the next time', async () => {
    putNote(run(), daily())
    await tick()
    receipt(20)
    chmodSync(join(run(), 'notes'), 0o500)
    try {
      turnOver(6)
      await tick(2)
      later(3_600_000)
      await tick(2)
      expect([stored().due, typed.length, state.noteLaunch]).toEqual([1000, 1, undefined])
      state.noteNext?.set(note().id, Date.now() - 1)  // As if the next time had come
      await tick()
      expect(typed).toHaveLength(2)
    } finally {
      chmodSync(join(run(), 'notes'), 0o700)
    }
  })

  test.skipIf(!hasJq)('the real hook takes the note, with the instructions of a note wake', async () => {
    const hook = join(process.env.SENTINEL_DIR!, 'bot-hook.sh')
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), hook)
    try {
      busy()
      await tick()
      const out = asSessionHook(lock(), () => spawnSync('bash', [hook, 'prompt', name], {
        input: JSON.stringify({ prompt: typed[0][1] }),
        env: { PATH: process.env.PATH ?? '', HOME: process.env.SENTINEL_DIR! },
      }).stdout.toString())
      const shared = NOTE_WAKE_PROMPT.slice(NOTE_WAKE_PROMPT.indexOf('A note marked as yours'), NOTE_WAKE_PROMPT.indexOf(', then call fetch_messages'))
      expect(shared.length).toBeGreaterThan(300)
      expect(out).toContain(shared)
      expect(out).not.toContain('fetch_messages')
      expect(out).toContain(`=== WAKE MESSAGE ===\n${buildNotesWakeFile({ kind: 'notes', chatId: CHANNEL, notes: [note()] })}\n=== END WAKE MESSAGE ===`)
      turnOver(0)
      utimesSync(join(run(), 'turn-ended'), new Date(Date.now() + 1000), new Date(Date.now() + 1000))
      rmSync(lock())
      await tick()
      expect(left()).toBe(0)
    } finally {
      rmSync(hook, { force: true })
    }
  })
})

describe('v242b the next time of a repeating note', () => {
  const zone = process.env.TZ
  // bun test runs in UTC. Deleting TZ would stop later changes of it from taking effect.
  afterEach(() => { process.env.TZ = zone ?? 'UTC' })
  const at = (y: number, mo: number, d: number, h = 8, m = 0) => new Date(y, mo - 1, d, h, m).getTime()

  test('is the first matching time strictly after now', () => {
    process.env.TZ = 'UTC'
    // 2027-01-01 is a Friday.
    expect(nextRepeat('day 08:00', at(2027, 1, 1, 7, 59))).toBe(at(2027, 1, 1))
    expect(nextRepeat('day 08:00', at(2027, 1, 1))).toBe(at(2027, 1, 2))
    expect(nextRepeat('weekday 08:00', at(2027, 1, 1))).toBe(at(2027, 1, 4))
    expect(nextRepeat('weekday 08:00', at(2027, 1, 2, 3))).toBe(at(2027, 1, 4))
    expect(nextRepeat('day 08:00', at(2027, 1, 31, 9))).toBe(at(2027, 2, 1))
    expect(nextRepeat('day 08:00', at(2027, 12, 31, 9))).toBe(at(2028, 1, 1))
    expect(nextRepeat('day 08:00', at(2027, 6, 20, 15))).toBe(at(2027, 6, 21))  // However old the last one
  })

  for (const [zoneName, spring, autumn] of [
    ['America/New_York', [2027, 3, 14], [2027, 11, 7]],
    ['Australia/Sydney', [2027, 10, 3], [2027, 4, 4]],
  ] as const) {
    test(`keeps the wall time across both changes in ${zoneName}`, () => {
      process.env.TZ = zoneName
      for (const [y, m, d] of [spring, autumn]) {
        const next = nextRepeat('day 08:00', at(y, m, d - 1))
        expect(next).toBe(at(y, m, d))
        expect(new Date(next).getHours()).toBe(8)
        expect(next - at(y, m, d - 1)).not.toBe(24 * 3_600_000)
      }
      // A time the clock skips that day is left out, as note.sh leaves it out; one it shows twice comes once.
      const [y, m, d] = spring
      expect(nextRepeat('day 02:30', at(y, m, d, 0, 0))).toBe(at(y, m, d + 1, 2, 30))
      const [y2, m2, d2] = autumn
      const hour = zoneName === 'America/New_York' ? '01:30' : '02:30'
      const first = nextRepeat(`day ${hour}`, at(y2, m2, d2, 0, 0))
      expect(new Date(first).getDate()).toBe(d2)
      expect(new Date(nextRepeat(`day ${hour}`, first + 1)).getDate()).toBe(d2 + 1)
    })
  }
})

describe.skipIf(!process.env.SENTINEL_DIR)('v242b a repeating note as read and shown', () => {
  const name = `test-every-${process.pid}`
  const run = () => runDirFor(name)
  afterEach(() => rmSync(run(), { recursive: true, force: true }))

  test('reads it, and an old note as before', () => {
    putNote(run(), noteOf(1, { every: 'weekday 08:00' }))
    putNote(run(), noteOf(2))
    expect(readNotes(name).notes).toEqual([noteOf(1, { every: 'weekday 08:00' }), noteOf(2)])
    expect('every' in readNotes(name).notes[1]).toBe(false)
  })

  test('says so in the list and in what the bot reads', () => {
    const note = noteOf(1, { every: 'weekday 08:00', due: new Date(2027, 0, 4, 8).getTime() })
    expect(notesList('W', [note], new Date(2027, 0, 3, 9).getTime())[0]).toContain('• tomorrow 08:00, every weekday — ')
    const file = buildNotesWakeFile({ kind: 'notes', chatId: '1', notes: [note, noteOf(2)] })
    expect(file.match(/^repeats: .*$/gm)).toEqual(['repeats: every weekday at 08:00'])
    expect(file.indexOf('repeats:')).toBeLessThan(file.indexOf('=== END OF NOTE 1 ==='))
  })
})
