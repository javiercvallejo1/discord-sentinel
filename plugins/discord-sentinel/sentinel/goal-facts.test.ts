// What a transcript says about the goal a session works towards.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { activityOf, decideTick, gatherTick, settingHasToWait, goalFacts, newBotState, runDirFor, transcriptActivityAt, TRANSCRIPT_TAIL_WINDOWS } from './sentinel.ts'
import { activeBase, minute, pinConversation, t0, tick } from './test-helpers.ts'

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
      user(40, '<local-command-stdout>Compacted</local-command-stdout>'),
    )).toBe(stop - 1000)
  })

  test('any other command, or words quoted in a message, still is one', () => {
    for (const content of [
      '<command-name>/goal</command-name>', '<command-name>/compacted</command-name>',
      'what is <local-command-stdout>?', [{ type: 'tool_result', content: 'x' }], undefined,
      [{ type: 'text', text: '<local-command-stdout>quoted</local-command-stdout>' }],
    ]) expect(activity(user(40, content))).toBe(stop + 40_000)
  })
})

describe('v26 decideTick with an active goal', () => {
  const rested = (still: number) => ({ stoppedAt: t0, turnEndedAt: t0, transcriptMtime: t0, now: t0 + still * minute, goalActive: true })
  const rules = {
    note: { noteDue: true },
    settings: { settingsAt: t0 - 1000 },
    idle: { idleTimeoutMinutes: 1 },
  }

  test('ends no session for a note, a setting or the idle time until the goal has stalled', () => {
    for (const [kill, rule] of Object.entries(rules)) {
      expect(tick({ ...rested(9), ...rule })).toEqual({})
      expect(tick({ ...rested(9), ...rule, goalActive: false })).toEqual({ kill: kill as any })
      expect(tick({ ...rested(10), ...rule })).toEqual({ kill: kill as any })
    }
  })

  test('does what it is asked, and still types a note', () => {
    expect(tick({ ...rested(1), sleepRequested: true })).toEqual({ kill: 'sleep' })
    expect(tick({ ...rested(1), newRequested: true })).toEqual({ kill: 'new' })
    expect(tick({ ...rested(1), noteDue: true, noteByTyping: true, typeNote: true })).toEqual({ type: 'note' })
  })
})

describe('v26 what a session with a goal is doing', () => {
  const at = (still: number, extra: object = {}) =>
    ({ ...activeBase, turnEndedAt: t0, transcriptMtime: t0, now: t0 + still * minute, goalActive: true, ...extra })

  test('it is working between its turns, until the goal has stalled', () => {
    for (const stoppedAt of [t0, undefined]) {
      expect(activityOf(at(9, { stoppedAt }))).toBe('working')
      expect(activityOf(at(10, { stoppedAt }))).toBe(stoppedAt ? 'idle' : 'waiting on background work')
    }
  })

  test('a setting is not put off for an idle moment between its turns', () => {
    expect(settingHasToWait(at(9), t0)).toBe(false)
    expect(settingHasToWait(at(9, { goalActive: false }), t0)).toBe(true)
    expect(settingHasToWait(at(10), t0)).toBe(true)
  })
})

describe.skipIf(!process.env.SENTINEL_DIR)('v26 gatherTick and the goal', () => {
  const name = `test-goal-${process.pid}`
  afterEach(() => { rmSync(runDirFor(name), { recursive: true, force: true }) })

  test('says a goal is active once the transcript rests', () => {
    const stopped = new Date(Date.now() - 60_000)
    const goal = (fields: object) => JSON.stringify({ type: 'attachment', timestamp: stopped.toISOString(), attachment: { type: 'goal_status', ...fields } })
    const state = newBotState({ token: 't', label: 'G' })
    state.status = 'active'
    mkdirSync(runDirFor(name), { recursive: true })
    const stop = join(runDirFor(name), 'stopped-at')
    writeFileSync(stop, '')
    utimesSync(stop, stopped, stopped)
    const gathered = (...lines: string[]) => {
      const path = pinConversation(name, lines)
      utimesSync(path, stopped, stopped)
      return gatherTick(name, state, undefined).goalActive
    }
    expect(gathered(goal({ met: false, sentinel: true, condition: 'invented goal' }))).toBe(true)
    expect(gathered(goal({ met: true, sentinel: true }))).toBe(false)
    expect(gathered('{}')).toBe(false)
  })
})

// As measured when Claude Code pauses the loop of a goal it keeps finding unmet.
describe.skipIf(!process.env.SENTINEL_DIR)('v26 a paused or stalled goal', () => {
  const name = `test-paused-${process.pid}`
  afterEach(() => { rmSync(runDirFor(name), { recursive: true, force: true }) })

  /** A turn that stopped `ago` seconds ago, with the given records after it. Times are seconds after the stop. */
  const session = (ago: number, records: Array<[number, object]>, fileAfter: number) => {
    const stop = Math.floor(Date.now() / 1000) * 1000 - ago * 1000
    const line = ([after, fields]: [number, object]) => JSON.stringify({ timestamp: new Date(stop + after * 1000).toISOString(), ...fields })
    mkdirSync(runDirFor(name), { recursive: true })
    const path = pinConversation(name, [line([-60, goal({ met: false, sentinel: true, condition: 'invented goal' })]), ...records.map(line)])
    utimesSync(path, new Date(stop + fileAfter * 1000), new Date(stop + fileAfter * 1000))
    for (const file of ['stopped-at', 'turn-ended']) {
      writeFileSync(join(runDirFor(name), file), '')
      utimesSync(join(runDirFor(name), file), new Date(stop), new Date(stop))
    }
    const state = newBotState({ token: 't', label: 'G', idle_timeout_minutes: 1 })
    state.status = 'active'
    const input = gatherTick(name, state, undefined)
    return { stop, path, input, decision: decideTick({ ...input, status: 'active', sessionActive: true }) }
  }
  const goal = (fields: object) => ({ type: 'attachment', attachment: { type: 'goal_status', ...fields } })
  const system = (subtype: string, extra: object = {}) => ({ type: 'system', subtype, ...extra })
  const feedback = { type: 'user', isMeta: true, message: { role: 'user', content: 'Stop hook feedback:\n[invented goal]: not yet' } }
  const pause = (at: number): Array<[number, object]> => [
    [at, feedback],
    [at, goal({ met: false, condition: 'invented goal', reason: 'not yet' })],
    [at, system('stop_hook_summary')],
    [at, system('informational', { level: 'warning', content: 'A hook blocked the turn from ending 9 consecutive times' })],
    [at - 0.5, system('informational', { level: 'notice', content: 'Goal paused · goal checks kept finding it unmet this turn · send a message to continue' })],
    [at, system('turn_duration')],
  ]
  const turn: [number, object] = [0, { type: 'assistant' }]

  for (const after of [3.04, 1]) {
    test(`is idle at once when paused, feedback ${after} s after the stop`, () => {
      const { stop, path, input, decision } = session(120, [turn, ...pause(after)], after)
      expect(goalFacts(path)).toMatchObject({ state: 'active', paused: true })
      expect(input.transcriptMtime).toBeLessThanOrEqual(stop + 3000)
      expect([activityOf(input), decision]).toEqual(['idle', { kill: 'idle' }])
    })
  }

  test('a goal judged again after a pause is not paused', () => {
    const { path } = session(120, [turn, ...pause(3.04), [60, goal({ met: false })]], 60)
    expect(goalFacts(path)?.paused).toBeUndefined()
  })

  test('holds through the think after a feedback record, for 10 minutes from what the file last got', () => {
    const records: Array<[number, object]> = [turn, [3.04, feedback], [200, goal({ met: false })]]
    const held = session(700, records, 200)  // 500 s since the file was written
    expect([activityOf(held.input), held.decision]).toEqual(['working', {}])
    const over = session(900, records, 200)
    expect([activityOf(over.input), over.decision]).toEqual(['idle', { kill: 'idle' }])
  })

  test('a tool call of 12 minutes in a goal turn is work', () => {
    const { stop, input, decision } = session(730, [turn, [3.04, feedback], [3.05, goal({ met: false })], [10, { type: 'assistant' }]], 10)
    expect(input.transcriptMtime).toBe(stop + 10_000)
    expect([activityOf(input), decision]).toEqual(['working', {}])
  })

  test('without a goal a feedback record is a turn', () => {
    const { stop, input } = session(120, [turn, [3, goal({ met: true, sentinel: true })], [10, feedback]], 10)
    expect(input.transcriptMtime).toBe(stop + 10_000)
  })
})
