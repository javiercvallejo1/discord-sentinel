// /sessions on: telling the owner when one of their sessions waits.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  forgetSessionList,
  newBotState,
  projectSessionsDir,
  readWatch,
  renderMessage,
  sessionNumbers,
  watchOff,
  watchOn,
  watchTick,
  WATCH_EVERY_MS,
  WATCH_QUIET_MS,
} from './sentinel.ts'

const T0 = 1_790_000_000_000
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const BOT = 'test-watch-a'
const OTHER = 'test-watch-b'

let root: string
let claudeDir: string
let agents: unknown[] | Error
let calls: number
let sent: string[]
let clock: number
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'test-watch-'))
  claudeDir = join(root, 'claude')
  agents = []; calls = 0; sent = []; clock = T0
  forgetSessionList(BOT); forgetSessionList(OTHER)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const deps = () => ({
  runAgents: async () => { calls++; if (agents instanceof Error) throw agents; return JSON.stringify(agents) },
  botPids: () => new Set<number>(), tmpDirs: [join(root, 'scratch')], claudeDir, now: () => clock,
})
const io = { notify: async (message: string) => { sent.push(message) } }
const labelOf = (bot: string) => bot === OTHER ? 'Other Bot' : undefined

/** A session whose last turn was `ago` ms before the clock. */
function session(n: number, ago: number, extra: object = {}, words = `words ${n}`) {
  const cwd = join(root, `p${n}`)
  mkdirSync(cwd, { recursive: true })
  const dir = projectSessionsDir(cwd, claudeDir)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${ID(n)}.jsonl`)
  writeFileSync(path, JSON.stringify({ type: 'assistant', timestamp: new Date(clock - ago).toISOString(), message: { content: [{ type: 'text', text: words }] } }) + '\n')
  return { pid: 100 + n, cwd, kind: 'interactive', startedAt: T0, sessionId: ID(n), name: `session-${n}`, status: 'idle', ...extra }
}
const state = () => newBotState({ token: 't', label: 'A' })
/** One minute-check at the current clock; settles what it started. */
async function check(s = state(), bot = BOT) {
  watchTick(bot, s, io, deps(), clock, root)
  while (s.watching) await new Promise(r => setTimeout(r, 1))
  return s
}
const minutes = (n: number) => n * 60_000

describe('/sessions on and off', () => {
  test('on answers with the list and what it will do, and reports nothing that already waits', async () => {
    agents = [session(1, minutes(30))]
    const answer = await watchOn(BOT, deps(), labelOf, root)
    expect(answer).toContain('session-1')
    expect(answer).toContain(renderMessage('watch_on', {}))
    expect(readWatch(root)?.bot).toBe(BOT)
    clock += minutes(10)
    await check()
    expect(sent).toEqual([])
  })

  test('tells of a session that has waited 2 minutes, once, with its words and the /take for it', async () => {
    await watchOn(BOT, deps(), labelOf, root)
    agents = [session(1, 30_000, {}, 'x'.repeat(900) + ' the end')]
    clock += WATCH_EVERY_MS
    await check()
    expect(sent).toEqual([])  // 90 seconds: not yet
    clock += WATCH_EVERY_MS
    await check()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('session-1')
    expect(sent[0]).toContain('the end')
    expect(Array.from(sent[0].split('\n').filter(l => l.startsWith('> ')).join('')).length).toBeLessThan(620)
    expect(sent[0]).toContain('/take 1')
    expect(sessionNumbers(BOT, clock)).toEqual([ID(1)])
    clock += WATCH_EVERY_MS
    await check()
    expect(sent).toHaveLength(1)
  })

  test('a new wait of the same session is told again, and a session that is working is not told', async () => {
    await watchOn(BOT, deps(), labelOf, root)
    agents = [session(1, minutes(5), { status: 'busy' })]
    clock += WATCH_EVERY_MS
    await check()
    expect(sent).toEqual([])
    agents = [session(1, minutes(5))]
    clock += WATCH_EVERY_MS
    await check()
    agents = [session(1, minutes(3))]  // it worked, and waits again
    clock += WATCH_EVERY_MS
    await check()
    expect(sent).toHaveLength(2)
  })

  test('the new session is added to the list the owner holds, after the numbers already there', async () => {
    agents = [session(1, minutes(30)), session(2, minutes(40))]
    await watchOn(BOT, deps(), labelOf, root)
    expect(sessionNumbers(BOT, clock)).toEqual([ID(1), ID(2)])
    agents = [...agents as any[], session(3, minutes(5))]
    clock += WATCH_EVERY_MS
    await check()
    expect(sent[0]).toContain('/take 3')
    expect(sessionNumbers(BOT, clock)).toEqual([ID(1), ID(2), ID(3)])
  })

  test('checks once a minute, only for the bot that watches', async () => {
    await watchOn(BOT, deps(), labelOf, root)
    const before = calls
    const mine = state()
    clock += WATCH_EVERY_MS
    await check(mine)
    watchTick(BOT, mine, io, deps(), clock + 1000, root)
    await check(mine, BOT)
    expect(calls - before).toBe(1)
    const theirs = state()
    clock += WATCH_EVERY_MS
    await check(theirs, OTHER)
    expect(calls - before).toBe(1)
  })

  test('turning it on in another bot moves it, and says so', async () => {
    await watchOn(BOT, deps(), labelOf, root)
    const answer = await watchOn(OTHER, deps(), bot => bot === BOT ? 'Bot A' : undefined, root)
    expect(readWatch(root)?.bot).toBe(OTHER)
    expect(answer).toContain(renderMessage('watch_moved', { other: 'Bot A' }))
    agents = [session(1, minutes(5))]
    clock += WATCH_EVERY_MS
    await check(state(), BOT)
    expect(sent).toEqual([])
    await check(state(), OTHER)
    expect(sent).toHaveLength(1)
  })

  test('off ends it, and says when it was not on', async () => {
    await watchOn(BOT, deps(), labelOf, root)
    expect(watchOff(root)).toBe(renderMessage('watch_off', {}))
    expect(existsSync(join(root, 'sessions-watch.json'))).toBe(false)
    agents = [session(1, minutes(5))]
    clock += WATCH_EVERY_MS
    const before = calls
    await check()
    expect([calls - before, sent]).toEqual([0, []])
    expect(watchOff(root)).toBe(renderMessage('watch_off_none', {}))
  })

  test('survives a restart: what was told is not told again', async () => {
    await watchOn(BOT, deps(), labelOf, root)
    agents = [session(1, minutes(5))]
    clock += WATCH_EVERY_MS
    await check()
    expect(sent).toHaveLength(1)
    clock += WATCH_EVERY_MS
    await check(state())  // a new daemon: no memory but the file
    expect(sent).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(root, 'sessions-watch.json'), 'utf8')).told).toHaveLength(1)
  })

  test('a claude agents that fails is no flood and no throw', async () => {
    await watchOn(BOT, deps(), labelOf, root)
    agents = new Error('unknown command')
    for (let i = 0; i < 3; i++) { clock += WATCH_EVERY_MS; await check() }
    expect(sent).toEqual([])
  })

  test('a watch file that is junk is no watch', async () => {
    writeFileSync(join(root, 'sessions-watch.json'), 'junk')
    expect(readWatch(root)).toBeNull()
    const before = calls
    clock += WATCH_EVERY_MS
    await check()
    expect(calls - before).toBe(0)
  })

  test('quiet time is the 2 minutes of the brief', () => {
    expect(WATCH_QUIET_MS).toBe(120_000)
  })
})
