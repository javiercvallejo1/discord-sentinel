// What a transcript says about the goal a session works towards.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { goalFacts, transcriptActivityAt, TRANSCRIPT_TAIL_WINDOWS } from './sentinel.ts'

describe('v26 goalFacts', () => {
  let dir: string
  let path: string
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()
  const goal = (minute: number, fields: object) => JSON.stringify({
    type: 'attachment', timestamp: at(minute), attachment: { type: 'goal_status', ...fields },
  })
  const set = (minute: number, condition: string) => goal(minute, { met: false, sentinel: true, condition })
  const cleared = (minute: number) => goal(minute, { met: true, sentinel: true })
  const write = (...lines: string[]) => writeFileSync(path, lines.join('\n') + '\n')
  const time = (minute: number) => Date.parse(at(minute))
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-goal-')); path = join(dir, 't.jsonl') })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('a goal that was set is active', () => {
    write(set(1, 'invented goal'))
    expect(goalFacts(path)).toEqual({ state: 'active', at: time(1), condition: 'invented goal' })
  })

  test('a judgement that says no condition keeps the one the goal was set with', () => {
    write(set(1, 'invented goal'), goal(2, { met: false, reason: 'not yet' }), 'not json', '{"type":"user","message":"\\"goal_status\\""}')
    expect(goalFacts(path)).toEqual({ state: 'active', at: time(2), condition: 'invented goal', reason: 'not yet' })
  })

  test('a met goal says why and after how many turns', () => {
    write(set(1, 'invented goal'), goal(3, { met: true, condition: 'invented goal', reason: 'done', iterations: 4, durationMs: 9, tokens: 9 }))
    expect(goalFacts(path)).toEqual({ state: 'met', at: time(3), condition: 'invented goal', reason: 'done', iterations: 4 })
  })

  test('a cleared goal names what was cleared', () => {
    write(set(1, 'invented goal'), goal(2, { met: false, reason: 'not yet' }), cleared(3))
    expect(goalFacts(path)).toEqual({ state: 'cleared', at: time(3), condition: 'invented goal' })
  })

  test('does not take the condition of an earlier goal', () => {
    write(set(1, 'old goal'), goal(2, { met: true, condition: 'old goal' }), goal(3, { met: false, sentinel: true }))
    expect(goalFacts(path)).toEqual({ state: 'active', at: time(3) })
  })

  test('looks further back for the record and for its condition', () => {
    const filler = JSON.stringify({ type: 'progress', pad: 'x'.repeat(70_000) })
    write(set(1, 'invented goal'), filler, goal(2, { met: false }), filler)
    expect(goalFacts(path)).toEqual({ state: 'active', at: time(2), condition: 'invented goal' })
    write(set(1, 'invented goal'), JSON.stringify({ pad: 'x'.repeat(TRANSCRIPT_TAIL_WINDOWS.at(-1)!) }))
    expect(goalFacts(path)).toBeUndefined()
  })

  test('sees what is written after it was last read', () => {
    write(set(1, 'invented goal'))
    expect(goalFacts(path)?.state).toBe('active')
    appendFileSync(path, cleared(2) + '\n')
    expect(goalFacts(path)?.state).toBe('cleared')
  })

  test('knows nothing without a goal record or a file', () => {
    write('{"type":"user"}')
    expect(goalFacts(path)).toBeUndefined()
    expect(goalFacts(join(dir, 'none.jsonl'))).toBeUndefined()
  })
})

describe('v26 activity after a manual compaction', () => {
  let dir: string
  let path: string
  const stop = Date.UTC(2026, 11, 1)
  const record = (seconds: number, fields: object) => JSON.stringify({ timestamp: new Date(stop + seconds * 1000).toISOString(), ...fields })
  const user = (seconds: number, content: unknown, extra: object = {}) => record(seconds, { type: 'user', message: { role: 'user', content }, ...extra })
  const activity = (...lines: string[]) => {
    writeFileSync(path, [record(-1, { type: 'assistant' }), ...lines].join('\n') + '\n')
    return transcriptActivityAt(path, stop + 90_000, stop)
  }
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-goal-')); path = join(dir, 't.jsonl') })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const name = '<command-name>/compact</command-name>\n <command-message>compact</command-message>'

  test('what /compact leaves is no turn', () => {
    expect(activity(
      record(40, { type: 'system', subtype: 'compact_boundary' }),
      user(40, 'summary', { isCompactSummary: true }),
      user(40, '<local-command-caveat>invented</local-command-caveat>', { isMeta: true }),
      user(40, name),
      user(40, [{ type: 'text', text: '<local-command-stdout>Compacted</local-command-stdout>' }]),
    )).toBe(stop - 1000)
  })

  test('any other command, or words quoted in a message, still is one', () => {
    for (const content of [
      '<command-name>/goal</command-name>', '<command-name>/compacted</command-name>',
      'what is <local-command-stdout>?', [{ type: 'tool_result', content: 'x' }], undefined,
    ]) expect(activity(user(40, content))).toBe(stop + 40_000)
  })
})
