// What the bots' sessions used: counting from transcripts, and the answer to /usage.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { formatTokens, trackUsage, usageAnswerFor, readUsageLedger } from './sentinel.ts'

const SESSION = '00000000-0000-4000-8000-0000000000b1'
const at = (day: number, hour = 12, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
const START = at(27, 9)
const NOW = at(27, 18)

let dir: string
let n = 0
let bot: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'usage-')); bot = `test-usage-${process.pid}-${n++}` })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const transcript = () => join(dir, 'projects', `${SESSION}.jsonl`)
const pin = (path = transcript()) => {
  mkdirSync(join(dir, 'run', bot), { recursive: true })
  writeFileSync(join(dir, 'run', bot, 'session.json'), JSON.stringify({ session_id: SESSION, transcript_path: path, source: 'startup' }))
}
const record = (when: number, id: string, out: number, inp = 1, create = 10, read = 100) => JSON.stringify({
  type: 'assistant', timestamp: new Date(when).toISOString(),
  message: { id, usage: { input_tokens: inp, cache_creation_input_tokens: create, cache_read_input_tokens: read, output_tokens: out } },
}) + '\n'
const put = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); appendFileSync(path, text) }
const track = (extra: { now?: number; started?: number | undefined } = {}) =>
  trackUsage(bot, { sessionStartedAt: 'started' in extra ? extra.started : START }, { now: extra.now ?? NOW, sentinelDir: dir, force: true })
const ledger = () => readUsageLedger(bot, dir)
const totalOf = (day: number) => ledger().days[new Date(2026, 11, day).toLocaleDateString('en-CA')]

describe('counting', () => {
  test('a message written as several records counts once', () => {
    pin()
    put(transcript(), record(at(27, 10), 'm1', 50) + record(at(27, 10), 'm1', 50) + record(at(27, 11), 'm2', 7))
    track()
    expect(totalOf(27)).toEqual({ o: 57, n: 22, r: 200 })
  })

  test('a message whose records come in two reads counts once', () => {
    pin()
    put(transcript(), record(at(27, 10), 'm1', 50))
    track()
    put(transcript(), record(at(27, 10), 'm1', 50))
    track()
    expect(totalOf(27)).toEqual({ o: 50, n: 11, r: 100 })
  })

  test('history from before the session is ignored', () => {
    pin()
    const old = Array.from({ length: 50 }, (_, i) => record(at(20, 10, i), `old${i}`, 5)).join('')
    put(transcript(), old + record(at(27, 10), 'm1', 3))
    track()
    expect(totalOf(27)).toEqual({ o: 3, n: 11, r: 100 })
    expect(totalOf(20)).toBeUndefined()
  })

  test('a long history is read from the end only', () => {
    pin()
    const filler = record(at(10, 10), 'x', 1).repeat(40_000)  // several MB
    put(transcript(), filler + record(at(27, 10), 'm1', 3))
    track()
    expect(totalOf(27)).toEqual({ o: 3, n: 11, r: 100 })
    expect(Object.keys(ledger().days)).toHaveLength(1)
  })

  test('only appended bytes are read next time', () => {
    pin()
    put(transcript(), record(at(27, 10), 'm1', 5))
    track()
    const offset = ledger().files[transcript()].offset
    expect(offset).toBe(statSync(transcript()).size)
    put(transcript(), record(at(27, 11), 'm2', 6))
    track()
    expect(totalOf(27)).toEqual({ o: 11, n: 22, r: 200 })
  })

  test('half a line at the end waits for the rest', () => {
    pin()
    const line = record(at(27, 10), 'm1', 5)
    put(transcript(), line.slice(0, 40))
    track()
    expect(totalOf(27)).toBeUndefined()
    put(transcript(), line.slice(40))
    track()
    expect(totalOf(27)).toEqual({ o: 5, n: 11, r: 100 })
  })

  test('a restart between two reads loses and doubles nothing', () => {
    pin()
    put(transcript(), record(at(27, 10), 'm1', 5))
    track()
    put(transcript(), record(at(27, 11), 'm2', 6))
    track()  // the ledger is all a new daemon has
    track()
    expect(totalOf(27)).toEqual({ o: 11, n: 22, r: 200 })
  })

  test('a file that shrank is read again, without counting a message twice', () => {
    pin()
    put(transcript(), record(at(27, 10), 'm1', 5) + record(at(27, 11), 'm2', 6))
    track()
    writeFileSync(transcript(), record(at(27, 11), 'm2', 6))
    track()
    expect(totalOf(27)).toEqual({ o: 11, n: 22, r: 200 })
    put(transcript(), record(at(27, 12), 'm3', 1))
    track()
    expect(totalOf(27)).toEqual({ o: 12, n: 33, r: 300 })
  })

  test('the helpers of the conversation count, nested folders too', () => {
    pin()
    const base = join(dir, 'projects', SESSION, 'subagents')
    put(transcript(), record(at(27, 10), 'm1', 5))
    put(join(base, 'agent-a.jsonl'), record(at(27, 10), 'h1', 2))
    put(join(base, 'deeper', 'agent-b.jsonl'), record(at(27, 10), 'h2', 3))
    put(join(base, 'model-calls', 'calls.jsonl.record'), record(at(27, 10), 'h3', 900))
    track()
    expect(totalOf(27)).toEqual({ o: 10, n: 33, r: 300 })
  })

  test('a day is the local date of the record', () => {
    pin()
    put(transcript(), record(at(26, 23, 59), 'm1', 1) + record(at(27, 0, 1), 'm2', 2))
    track({ started: at(26, 20) })
    expect(totalOf(26)).toEqual({ o: 1, n: 11, r: 100 })
    expect(totalOf(27)).toEqual({ o: 2, n: 11, r: 100 })
  })

  test('a new transcript after /clear is followed, and the old one is read to its end', () => {
    pin()
    put(transcript(), record(at(27, 10), 'm1', 5))
    track()
    put(transcript(), record(at(27, 11), 'm2', 1))
    const second = join(dir, 'projects', 'second.jsonl')
    put(second, record(at(27, 12), 'm3', 2))
    pin(second)
    track()
    expect(totalOf(27)).toEqual({ o: 8, n: 33, r: 300 })
  })

  test('days and files older than 35 days are forgotten', () => {
    pin()
    mkdirSync(join(dir, 'run', bot), { recursive: true })
    const ancient = at(27) - 40 * 86_400_000
    writeFileSync(join(dir, 'run', bot, 'usage.json'), JSON.stringify({
      version: 1, since: ancient, ids: [],
      days: { '2026-11-01': { o: 1, n: 1, r: 1 }, '2026-12-20': { o: 2, n: 2, r: 2 } },
      files: { '/gone.jsonl': { offset: 5, size: 5, ino: 1, seen: ancient } },
    }))
    put(transcript(), record(at(27, 10), 'm1', 5))
    track()
    expect(Object.keys(ledger().days).sort()).toEqual(['2026-12-20', '2026-12-27'])
    expect(Object.keys(ledger().files)).toEqual([transcript()])
  })

  test('a broken ledger starts over, and the file is private', () => {
    pin()
    mkdirSync(join(dir, 'run', bot), { recursive: true })
    writeFileSync(join(dir, 'run', bot, 'usage.json'), '{ not json')
    put(transcript(), record(at(27, 10), 'm1', 5))
    expect(() => track()).not.toThrow()
    expect(totalOf(27)).toEqual({ o: 5, n: 11, r: 100 })
    expect(statSync(join(dir, 'run', bot, 'usage.json')).mode & 0o777).toBe(0o600)
  })

  test('a failure never escapes', () => {
    pin('/nonexistent/file.jsonl')
    expect(() => track()).not.toThrow()
    rmSync(join(dir, 'run'), { recursive: true })
    writeFileSync(join(dir, 'run'), 'a file where the folder should be')
    expect(() => track()).not.toThrow()
  })

  test('is at most every 30 seconds unless forced', () => {
    pin()
    put(transcript(), record(at(27, 10), 'm1', 5))
    const state = { sessionStartedAt: START }
    trackUsage(bot, state, { now: NOW, sentinelDir: dir })
    put(transcript(), record(at(27, 11), 'm2', 6))
    trackUsage(bot, state, { now: NOW + 10_000, sentinelDir: dir })
    expect(totalOf(27)?.o).toBe(5)
    trackUsage(bot, state, { now: NOW + 31_000, sentinelDir: dir })
    expect(totalOf(27)?.o).toBe(11)
  })
})

describe('the answer', () => {
  const pool = (...labels: string[]): [string, { config: { label: string } }][] => labels.map((label, i) => [`test-ans-${i}`, { config: { label } }])
  const ledgerFor = (name: string, days: Record<string, { o: number; n: number; r: number }>) => {
    mkdirSync(join(dir, 'run', name), { recursive: true })
    writeFileSync(join(dir, 'run', name, 'usage.json'), JSON.stringify({ version: 1, since: at(27, 8), ids: [], days, files: {} }))
  }

  test('tokens are written short', () => {
    expect([0, 950, 1500, 45_000, 1_200_000, 9_000_000, 88_000_000, 2_300_000_000].map(formatTokens))
      .toEqual(['0', '950', '1.5k', '45k', '1.2M', '9M', '88M', '2.3B'])
  })

  test('lists every bot, with today and the last 7 days', () => {
    ledgerFor('test-ans-0', {
      '2026-12-27': { o: 45_000, n: 1_200_000, r: 88_000_000 },
      '2026-12-26': { o: 1000, n: 1000, r: 1000 },
    })
    const text = usageAnswerFor(pool('Agent 1', 'Agent 2'), { now: NOW, sentinelDir: dir })
    expect(text).toContain('**Tokens used** (counted since 26 Dec)')
    expect(text).toContain('**Agent 1** · today: 45k written, 1.2M new, 88M re-read · 7 days: 46k written, 1.2M new, 88M re-read')
    expect(text).toContain('**Agent 2** · today: none · 7 days: none')
    expect(text).toContain('Written = output.')
  })

  test('counted since is not later than the oldest day counted', () => {
    ledgerFor('test-ans-0', { '2026-12-25': { o: 1, n: 1, r: 1 } })
    expect(usageAnswerFor(pool('Agent 1'), { now: NOW, sentinelDir: dir })).toContain('(counted since 25 Dec)')
  })

  test('says so when no bot has a ledger', () => {
    const text = usageAnswerFor(pool('Agent 1'), { now: NOW, sentinelDir: dir })
    expect(text).toContain('Nothing counted yet')
    expect(text).not.toContain('Agent 1')
  })

  test('stays under 2000 characters with 20 bots', () => {
    const labels = Array.from({ length: 20 }, (_, i) => `A bot with a rather long label ${i}`)
    labels.forEach((_, i) => ledgerFor(`test-ans-${i}`, { '2026-12-27': { o: 45_000, n: 1_200_000, r: 88_000_000 } }))
    const text = usageAnswerFor(pool(...labels), { now: NOW, sentinelDir: dir })
    expect(text.length).toBeLessThan(2000)
    expect(text).toContain('A bot with a rather long label 0')
  })
})
