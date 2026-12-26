// note.sh.
import { describe, expect, test, beforeEach } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { readNotes } from '../sentinel/sentinel.ts'
import { outer, mode, standIn, useSentinelDir } from './test-helpers.ts'

useSentinelDir()

// ── note.sh ─────────────────────────────────────────────────────────────────

describe('note.sh', () => {
  const NOTE_BOT = 'test-agent'
  const TOKEN = 'test-secret-token-value'
  let target: string

  beforeEach(() => {
    target = join(outer, 'note install')
    mkdirSync(target, { recursive: true })
    copyFileSync(join(import.meta.dir, 'note.sh'), join(target, 'note'))
    chmodSync(join(target, 'note'), 0o755)
    writeFileSync(join(target, 'bots.json'), JSON.stringify({
      _config: { owner_id: '1' }, [NOTE_BOT]: { token: TOKEN }, 'test-other': { token: TOKEN },
    }))
  })

  function note(args: string[], opts: { stdin?: string; env?: Record<string, string>; direct?: boolean } = {}) {
    // One test runs it directly, for the shebang and the mode.
    const script = join(target, 'note')
    const r = Bun.spawnSync([...(opts.direct ? [] : ['/bin/bash']), script, ...args], {
      stdin: Buffer.from(opts.stdin ?? ''),
      env: { PATH: process.env.PATH ?? '', HOME: join(outer, 'h'), SENTINEL_DIR: target, TZ: 'UTC', ...opts.env },
      cwd: outer,
      timeout: 15_000,
    })
    const stdout = r.stdout.toString()
    const stderr = r.stderr.toString()
    expect(stdout + stderr).not.toContain(TOKEN)
    return { code: r.exitCode, stdout, stderr }
  }
  const notesDir = () => join(target, 'run', NOTE_BOT, 'notes')
  const files = () => (existsSync(notesDir()) ? readdirSync(notesDir()).sort() : [])
  const stored = () => files().map(f => JSON.parse(readFileSync(join(notesDir(), f), 'utf8')))
  const only = () => {
    expect(files()).toHaveLength(1)
    return stored()[0]
  }
  /** A note file written by hand. */
  const place = (id: string, extra: Record<string, unknown> = {}, name = `${id}.json`) => {
    mkdirSync(notesDir(), { recursive: true })
    writeFileSync(join(notesDir(), name), JSON.stringify(
      { id, due: Date.UTC(2030, 0, 2, 3, 4), created: 1, from: 'local', origin: '', text: 'hello', ...extra }))
  }
  const ID = (n: number) => `${String(n).padStart(13, '0')}-0000000a`
  const refused = (r: ReturnType<typeof note>, code: number) => {
    expect(r.code).toBe(code)
    expect(r.stdout).toBe('')
    expect(r.stderr.split('\n').filter(Boolean)).toHaveLength(1)
  }

  test('writes one private note with exactly the contract keys', () => {
    const before = Date.now()
    const r = note([NOTE_BOT, 'now', 'check', 'the build'], { direct: true })
    const after = Date.now()
    expect(r.code).toBe(0)
    const n = only()
    expect(Object.keys(n)).toEqual(['id', 'due', 'created', 'from', 'origin', 'text'])
    expect(n.id).toMatch(/^[0-9]{13}-[0-9a-f]{8}$/)
    expect(files()).toEqual([`${n.id}.json`])
    expect(Number(n.id.slice(0, 13))).toBe(n.created)
    expect(n.created).toBeGreaterThanOrEqual(before - 5)
    expect(n.created).toBeLessThanOrEqual(after + 5)
    expect(n.due).toBe(n.created)
    expect([n.from, n.origin, n.text]).toEqual(['local', '', 'check the build'])
    expect(r.stdout).toBe(`Note ${n.id} for ${NOTE_BOT} is due now.\n`)
    expect(mode(notesDir())).toBe(0o700)
    expect(mode(join(target, 'run', NOTE_BOT))).toBe(0o700)
    expect(mode(join(notesDir(), `${n.id}.json`))).toBe(0o600)
  })

  test('--from-bot and --origin, in either order, before the text only', () => {
    note([NOTE_BOT, 'now', '--origin', 'my app.2_x-y', '--from-bot', 'a', '--from-bot', '--origin'])
    const n = only()
    expect([n.from, n.origin, n.text]).toEqual(['bot', 'my app.2_x-y', 'a --from-bot --origin'])
  })

  for (const [name, label] of [['too long', 'x'.repeat(41)], ['a slash', 'a/b'], ['a quote', "a'b"], ['a newline', 'a\nb'], ['not ASCII', 'año']]) {
    test(`an origin with ${name} becomes empty`, () => {
      expect(note([NOTE_BOT, 'now', '--origin', label, 'x']).code).toBe(0)
      expect(only().origin).toBe('')
    })
  }
  test('an origin of 40 characters is kept', () => {
    note([NOTE_BOT, 'now', '--origin', 'x'.repeat(40), 'x'])
    expect(only().origin).toBe('x'.repeat(40))
  })

  test('the text can come from standard input, and is cleaned', () => {
    const r = note([NOTE_BOT, 'now', '-'], { stdin: ' \n\t a\r\nb\rc d e\u0001\u0000\u007f\u001bf\tg "$HOME" `x` \\ \n\n' })
    expect(r.code).toBe(0)
    expect(only().text).toBe('a\nb\nc\nd\ne' + 'f\tg "$HOME" `x` \\')
  })

  test('the text does not need a jq that can open /dev/stdin, as on Windows', () => {
    const bin = join(outer, 'windows-jq')
    const tmp = join(outer, 'note-tmp')
    for (const folder of [bin, tmp]) mkdirSync(folder, { recursive: true })
    standIn(join(bin, 'jq'), '#!/bin/bash\nfor a in "$@"; do [ "$a" != /dev/stdin ] || exit 2; done\nPATH="${PATH#*:}" exec jq "$@"\n')
    const env = { PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp }
    expect(note([NOTE_BOT, 'now', 'from', 'arguments'], { env }).code).toBe(0)
    expect(note([NOTE_BOT, 'now', '-'], { stdin: 'from input', env }).code).toBe(0)
    expect(stored().map(n => n.text).sort()).toEqual(['from arguments', 'from input'])
    expect(readdirSync(tmp)).toEqual([])
  })

  test('2000 code points are accepted, counted after cleaning', () => {
    const text = '😀'.repeat(2000)
    expect(note([NOTE_BOT, 'now', '-'], { stdin: `  ${text}\u0007\n` }).code).toBe(0)
    expect(only().text).toBe(text)
  })

  // jq 1.7's -R splits a character that falls across two of its reads.
  test('long multi-byte text arrives intact, as arguments and on standard input', () => {
    for (const shift of ['a', 'ab', 'abc']) {
      const text = shift + 'ñ😀'.repeat(900)
      expect(note([NOTE_BOT, 'now', '-'], { stdin: ' '.repeat(5000) + text }).code).toBe(0)
      expect(note([NOTE_BOT, 'now', text]).code).toBe(0)
      expect(stored().filter(n => n.text === text)).toHaveLength(2)
    }
  })

  for (const [name, args, stdin] of [
    ['2001 code points', ['-'], 'ñ'.repeat(2001)],
    ['nothing on standard input', ['-'], ''],
    ['only blanks and control characters', ['-'], ' \r\n\t\u0001 '],
    ['an empty argument', [''], ''],
    ['no text at all', [], ''],
    ['only options', ['--from-bot'], ''],
    ['--origin without a value', ['--origin'], ''],
  ] as const) {
    test(`refuses ${name} with exit 2 and writes nothing`, () => {
      refused(note([NOTE_BOT, 'now', ...args], { stdin }), 2)
      expect(existsSync(join(target, 'run'))).toBe(false)
    })
  }

  for (const [when, ms, span] of [['+1m', 60_000, '1 min'], ['+30m', 1_800_000, '30 min'], ['+2h', 7_200_000, '2 h 0 min'], ['+1d', 86_400_000, '1 d 0 h'], ['+30d', 2_592_000_000, '30 d 0 h'], ['+720h', 2_592_000_000, '30 d 0 h'], ['+43200m', 2_592_000_000, '30 d 0 h']] as const) {
    test(`${when} is due that much after its creation`, () => {
      const r = note([NOTE_BOT, when, 'x'])
      expect(r.code).toBe(0)
      const n = only()
      expect(n.due - n.created).toBe(ms)
      const printed = new Date(n.due).toISOString().slice(0, 16).replace('T', ' ')
      expect(r.stdout).toBe(`Note ${n.id} for ${NOTE_BOT} is due ${printed} (local time), in ${span}.\n`)
    })
  }

  for (const when of ['+0m', '+31d', '+721h', '+43201m', '+999999999999999999999m', '+1s', '+1', '1m', '+-1m', '+1.5h', '+01m', '24:00', '12:60', '9:0', ':00', '009:00', '30:00', '12:00:00', 'soon', 'NOW', '', '+1m\n']) {
    test(`refuses the time ${JSON.stringify(when)}`, () => {
      refused(note([NOTE_BOT, when, 'x']), 2)
      expect(files()).toEqual([])
    })
  }

  // The clock is given to note, so that nothing here depends on when the tests run.
  const noteAt = (now: string, when: string, TZ = 'UTC') =>
    note([NOTE_BOT, when, 'x'], { env: { TZ, SENTINEL_NOTE_TEST_NOW_MS: String(Date.parse(now)) } })
  const expectDue = (r: ReturnType<typeof note>, now: string, due: string, printed: string) => {
    expect(r.code).toBe(0)
    const n = only()
    expect(n.created).toBe(Date.parse(now))
    expect(new Date(n.due).toISOString()).toBe(new Date(due).toISOString())
    expect(r.stdout).toBe(`Note ${n.id} for ${NOTE_BOT} is due ${printed}.\n`)
  }

  for (const [name, now, when, due, printed] of [
    ['one minute ahead', '2027-01-05T22:50:00Z', '22:51', '2027-01-05T22:51:00Z', '2027-01-05 22:51 (local time), in 1 min'],
    ['seconds ahead', '2027-01-05T22:50:59.500Z', '22:51', '2027-01-05T22:51:00Z', '2027-01-05 22:51 (local time), in 1 min'],
    ['hours ahead, counted in whole minutes', '2027-01-05T13:00:05Z', '15:00', '2027-01-05T15:00:00Z', '2027-01-05 15:00 (local time), in 1 h 59 min'],
    ['written with one digit', '2027-01-05T08:00:00Z', '9:00', '2027-01-05T09:00:00Z', '2027-01-05 09:00 (local time), in 1 h 0 min'],
    ['just after midnight, asked just before', '2027-01-05T23:59:30Z', '0:00', '2027-01-06T00:00:00Z', '2027-01-06 00:00 (local time), in 1 min'],
    ['120 seconds past, so tomorrow', '2027-01-05T22:53:00Z', '22:51', '2027-01-06T22:51:00Z', '2027-01-06 22:51 (local time), in 23 h 58 min'],
    ['121 seconds past, so tomorrow', '2027-01-05T22:53:01Z', '22:51', '2027-01-06T22:51:00Z', '2027-01-06 22:51 (local time), in 23 h 57 min'],
  ] as const) {
    test(`the time of day ${name}`, () => {
      expectDue(noteAt(now, when), now, due, printed)
    })
  }

  for (const [name, now, when] of [
    ['this very instant', '2027-01-05T22:51:00Z', '22:51'],
    ['a few seconds past', '2027-01-05T22:51:03Z', '22:51'],
    ['119 seconds past', '2027-01-05T22:52:59Z', '22:51'],
    ['just before midnight, asked just after', '2027-01-06T00:00:30Z', '23:59'],
  ] as const) {
    test(`the time of day ${name} is due now`, () => {
      const r = noteAt(now, when)
      expect(r.code).toBe(0)
      const n = only()
      expect([n.created, n.due]).toEqual([Date.parse(now), Date.parse(now)])
      expect(r.stdout).toBe(`Note ${n.id} for ${NOTE_BOT} is due now.\n`)
    })
  }

  // Kolkata is UTC+05:30 all year.
  test('the time of day is read on the local clock', () => {
    const now = '2027-01-05T10:00:00Z'
    expectDue(noteAt(now, '16:00', 'Asia/Kolkata'), now, '2027-01-05T10:30:00Z', '2027-01-05 16:00 (local time), in 30 min')
  })

  // In New York the clock goes from 02:00 to 03:00 on 2027-03-14.
  for (const [name, now, when] of [
    ['still to be skipped', '2027-03-14T06:00:00Z', '02:30'],
    ['skipped a moment ago', '2027-03-14T07:00:30Z', '02:59'],
  ] as const) {
    test(`a time of day ${name} by summer time is due the day after`, () => {
      expect(noteAt(now, when, 'America/New_York').code).toBe(0)
      expect(new Date(only().due).toISOString()).toBe(`2027-03-15T0${Number(when.slice(0, 2)) + 4}:${when.slice(3)}:00.000Z`)
    })
  }

  for (const [when, span] of [
    ['+59m', '59 min'], ['+60m', '1 h 0 min'], ['+135m', '2 h 15 min'], ['+1439m', '23 h 59 min'],
    ['+1440m', '1 d 0 h'], ['+1499m', '1 d 0 h'], ['+25h', '1 d 1 h'],
  ] as const) {
    test(`the answer to ${when} says in ${span}`, () => {
      const r = noteAt('2027-01-05T00:00:00Z', when)
      expect(r.code).toBe(0)
      expect(r.stdout).toEndWith(`(local time), in ${span}.\n`)
    })
  }

  for (const [name, bot] of [['a name not listed', 'test-nobody'], ['_config', '_config'], ['a path', '../test-agent'], ['two lines', 'test\nagent']]) {
    test(`refuses ${name} as the bot and lists the bots`, () => {
      const r = note([bot, 'now', 'x'])
      refused(r, 2)
      expect(r.stderr).toContain('test-agent, test-other')
      expect(existsSync(join(target, 'run'))).toBe(false)
    })
  }

  for (const [name, arrange] of [
    ['missing', () => rmSync(join(target, 'bots.json'))],
    ['not JSON', () => writeFileSync(join(target, 'bots.json'), `{"x":"${TOKEN}",`)],
    ['not an object', () => writeFileSync(join(target, 'bots.json'), '[]')],
  ] as const) {
    test(`exits 1 when bots.json is ${name}`, () => {
      arrange()
      refused(note([NOTE_BOT, 'now', 'x']), 1)
    })
  }

  test('exits 1 and leaves nothing behind when the note cannot be written', () => {
    mkdirSync(join(target, 'run'), { recursive: true })
    writeFileSync(join(target, 'run', NOTE_BOT), 'a file where the folder goes')
    refused(note([NOTE_BOT, 'now', 'x']), 1)
  })

  test('the 21st pending note is refused with exit 3; files that are not notes do not count', () => {
    for (let i = 1; i <= 19; i++) place(ID(i))
    place(ID(50), {}, `${ID(50)}.json.failed`)
    place(ID(51), { from: 'x' })
    expect(note([NOTE_BOT, 'now', 'the 20th']).code).toBe(0)
    const before = files()
    const r = note([NOTE_BOT, 'now', 'x'])
    refused(r, 3)
    expect(r.stderr).toBe(`${NOTE_BOT} already has 20 notes pending. Cancel one with: note ${NOTE_BOT} --cancel <id>\n`)
    expect(files()).toEqual(before)
  })

  test('--list shows soonest first, by due then id, with who left each', () => {
    const due = Date.UTC(2030, 0, 2, 3, 4)
    place(ID(3), { due, from: 'bot', text: 'third' })
    place(ID(1), { due: due + 60_000, origin: 'ci job', text: 'last' })
    place(ID(2), { due, origin: '', text: 'line one\nline two ' + '😀'.repeat(100) })
    const r = note([NOTE_BOT, '--list'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(
      `${ID(2)}  2030-01-02 03:04  this computer  line one line two ${'😀'.repeat(62)}\n` +
      `${ID(3)}  2030-01-02 03:04  its own follow-up  third\n` +
      `${ID(1)}  2030-01-02 03:05  this computer (ci job)  last\n`)
  })

  test('--list prints in the local time zone', () => {
    place(ID(1))
    expect(note([NOTE_BOT, '--list'], { env: { TZ: 'Asia/Kolkata' } }).stdout).toContain('  2030-01-02 08:34  ')
  })

  const NOT_NOTES: Array<[string, () => void]> = [
    ['not JSON', () => writeFileSync(join(notesDir(), `${ID(2)}.json`), '{')],
    ['two objects', () => writeFileSync(join(notesDir(), `${ID(2)}.json`), '{} {}')],
    ['a wrong from', () => place(ID(2), { from: 'x' })],
    ['a due that is not a whole number', () => place(ID(2), { due: 1.5 })],
    ['a due that is text', () => place(ID(2), { due: '1' })],
    ['a huge due', () => place(ID(2), { due: 1e300 })],
    ['no text left after cleaning', () => place(ID(2), { text: ' \u0001 ' })],
    ['too long a text', () => place(ID(2), { text: 'a'.repeat(2001) })],
    ['an extra key', () => place(ID(2), { more: 1 })],
    ['the id of another file', () => place(ID(3), {}, `${ID(2)}.json`)],
    ['a name that is no id', () => place(ID(2), {}, 'x.json')],
    ['a name that starts with a dot', () => place(ID(2), {}, `.tmp-${ID(2)}`)],
    ['a folder', () => mkdirSync(join(notesDir(), `${ID(2)}.json`))],
    ['a symlink', () => { place(ID(2), {}, '.real'); symlinkSync(join(notesDir(), '.real'), join(notesDir(), `${ID(2)}.json`)) }],
  ]
  for (const [name, arrange] of NOT_NOTES) {
    test(`${name} is not a note: not listed, not cancelled`, () => {
      mkdirSync(notesDir(), { recursive: true })
      arrange()
      const before = files()
      expect(note([NOTE_BOT, '--list']).stdout).toBe(`No notes pending for ${NOTE_BOT}.\n`)
      expect(note([NOTE_BOT, '--cancel', 'all']).stdout).toBe(`Cancelled 0 note(s) for ${NOTE_BOT}.\n`)
      refused(note([NOTE_BOT, '--cancel', ID(2)]), 2)
      expect(files()).toEqual(before)
    })
  }

  test('--list never prints control characters from a file written by hand', () => {
    place(ID(1), { text: 'a\u001b[31mb\rc', origin: 'x\u001b' })
    expect(note([NOTE_BOT, '--list']).stdout).toBe(`${ID(1)}  2030-01-02 03:04  this computer  a[31mb c\n`)
  })

  test('--list without any note says so and creates nothing', () => {
    expect(note([NOTE_BOT, '--list']).stdout).toBe(`No notes pending for ${NOTE_BOT}.\n`)
    expect(existsSync(join(target, 'run'))).toBe(false)
  })

  test('--cancel removes one, then all', () => {
    place(ID(1)); place(ID(2)); place(ID(3))
    expect(note([NOTE_BOT, '--cancel', ID(2)]).stdout).toBe(`Cancelled 1 note(s) for ${NOTE_BOT}.\n`)
    expect(files()).toEqual([`${ID(1)}.json`, `${ID(3)}.json`])
    expect(note([NOTE_BOT, '--cancel', 'all']).stdout).toBe(`Cancelled 2 note(s) for ${NOTE_BOT}.\n`)
    expect(files()).toEqual([])
  })

  for (const [name, args] of [
    ['an id that is not there', ['--cancel', ID(9)]],
    ['a path as the id', ['--cancel', '../../bots']],
    ['no id', ['--cancel']],
    ['two ids', ['--cancel', ID(1), ID(1)]],
    ['--list with more', ['--list', 'x']],
    ['nothing after the bot', []],
  ] as const) {
    test(`refuses ${name}`, () => {
      place(ID(1))
      refused(note([NOTE_BOT, ...args]), 2)
      expect(files()).toEqual([`${ID(1)}.json`])
    })
  }

  describe('v242b repeating notes', () => {
    const add = (args: string[], now = '2027-01-01T08:00:00Z', TZ = 'UTC') =>
      note([NOTE_BOT, ...args], { env: { TZ, SENTINEL_NOTE_TEST_NOW_MS: String(Date.parse(now)) } })
    const iso = () => new Date(only().due).toISOString().slice(0, 16)

    // 2027-01-01 is a Friday.
    for (const [name, args, now, due] of [
      ['daily, the time just reached', ['08:00', '--from-bot', '--every', 'day', 'x'], undefined, '2027-01-02T08:00'],
      ['weekdays, over a weekend', ['08:00', '--every', 'weekday', '--from-bot', 'x'], undefined, '2027-01-04T08:00'],
      ['one digit, later today', ['9:00', '--origin', 'a', '--every', 'day', 'x'], undefined, '2027-01-01T09:00'],
    ] as const) {
      test(name, () => {
        const r = add([...args], now)
        expect(r.code).toBe(0)
        expect(iso()).toBe(due)
        const every = args.includes('weekday') ? 'weekday' : 'day'
        expect(only().every).toBe(`${every} ${args[0].padStart(5, '0')}`)
        expect(r.stdout).toContain(`, then every ${every}.`)
        expect(add(['--list']).stdout).toContain(`, every ${every}  `)
      })
    }

    test('a weekday note across the autumn change', () => {
      expect(add(['08:00', '--every', 'weekday', 'x'], '2027-11-05T13:00:00Z', 'America/New_York').code).toBe(0)
      expect(iso()).toBe('2027-11-08T13:00')
    })

    for (const args of [
      ['now', '--every', 'day', 'x'], ['+1h', '--every', 'day', 'x'], ['08:00', '--every', 'week', 'x'],
      ['08:00', '--every'], ['08:00', '--every', 'day', '--every', 'day', 'x'],
    ]) {
      test(`refuses ${args.join(' ')}`, () => {
        refused(add(args), 2)
        expect(files()).toEqual([])
      })
    }

    test('it counts once, and is cancelled like any note', () => {
      add(['08:00', '--every', 'day', 'x'])
      expect(add(['--cancel', only().id]).stdout).toBe(`Cancelled 1 note(s) for ${NOTE_BOT}.\n`)
      expect(files()).toEqual([])
    })

    test('the daemon, note and doctor take and refuse the same files', () => {
      const good = [{}, { every: 'day 08:00' }, { every: 'weekday 23:59' }, { every: 'day 00:00' }]
      const bad = [
        { every: null }, { every: '' }, { every: 8 }, { every: 'day' }, { every: 'day 8:00' }, { every: 'day 24:00' },
        { every: 'day 08:60' }, { every: 'Day 08:00' }, { every: 'month 08:00' }, { every: 'day 08:00 ' },
        { every: 'day 08:00\n' }, { every: 'day 08:00', extra: 1 }, { evry: 'day 08:00' },
      ]
      const samples = [...good, ...bad]
      samples.forEach((extra, i) => place(ID(i), extra))
      const wanted = good.map((_, i) => ID(i))
      expect(readNotes(NOTE_BOT, target).notes.map(n => n.id).sort()).toEqual(wanted)
      expect(add(['--list']).stdout.trim().split('\n').map(l => l.split(' ')[0]).sort()).toEqual(wanted)
      const reader = (script: string) =>
        ['note_jq_defs', 'read_note'].map(fn =>
          readFileSync(join(import.meta.dir, script), 'utf8').match(new RegExp(`^ *${fn}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm'))![0]).join('\n')
      const doctor = Bun.spawnSync(['bash', '-c', `${reader('doctor.sh')}\nfor f in "$1"/*.json; do read_note "$f" >/dev/null && basename "$f" .json; done; true`, '_', notesDir()])
      expect(doctor.stdout.toString().trim().split('\n').sort()).toEqual(wanted)
    })
  })

  test('the manifest deploys it as note, executable, last', () => {
    const lines = readFileSync(join(import.meta.dir, '..', 'sentinel', 'runtime-files.txt'), 'utf8').trimEnd().split('\n')
    expect(lines.at(-1)).toBe('scripts/note.sh\tnote\t755')
  })

  test('shares the directory rule and the note reader with doctor', () => {
    const fn = (script: string, name: string) =>
      readFileSync(join(import.meta.dir, script), 'utf8').match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm'))?.[0] ?? ''
    for (const name of ['resolve_sentinel_dir', 'read_note']) {
      expect(fn('note.sh', name)).not.toBe('')
      expect(fn('note.sh', name)).toBe(fn('doctor.sh', name))
    }
  })
})
