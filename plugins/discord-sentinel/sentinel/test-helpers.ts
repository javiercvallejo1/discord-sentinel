/**
 * Shared by the daemon tests (the *.test.ts files beside this one).
 *
 * Run from the plugin root:   bun run test
 * SENTINEL_DIR must point at scratch space because sentinel.ts creates its
 * locks/logs/personalities directories as soon as it is imported.
 */
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  decideTick,
  matchScreenSessions,
  type Note,
  quitScreen,
  runDirFor,
  type TickInput,
} from './sentinel.ts'

export const CLAUDE = '/usr/local/bin/claude'

// ── 2.3: notes ───────────────────────────────────────────────────────────────
export const noteId = (n: number) => `1790000000000-${n.toString(16).padStart(8, '0')}`
export const noteOf = (n: number, extra: Partial<Note> = {}): Note =>
  ({ id: noteId(n), due: 1_790_000_000_000, created: 1_790_000_000_000, from: 'local', origin: '', text: `note ${n}`, ...extra })
export const putNote = (dir: string, note: object & { id: string }, name = `${note.id}.json`) => {
  mkdirSync(join(dir, 'notes'), { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'notes', name), JSON.stringify(note), { mode: 0o600 })
}

/**
 * Run the real hook as the bot would: with the process named in its lock above
 * it. The test process stands in for the session meanwhile, so never tick inside.
 */
export function asSessionHook<T>(lockPath: string, run: () => T): T {
  const session = readFileSync(lockPath, 'utf8')
  writeFileSync(lockPath, `${process.pid}\n`)
  try {
    return run()
  } finally {
    writeFileSync(lockPath, session)
  }
}

export const TRANSCRIPT_SESSION = '00000000-0000-4000-8000-000000000001'
/** A conversation record as a turn writes it: it says when. */
export const turnRecord = (at: number, extra: object = {}) => JSON.stringify({
  type: 'assistant', sessionId: TRANSCRIPT_SESSION,
  uuid: '00000000-0000-4000-8000-0000000000a1', timestamp: new Date(at).toISOString(), ...extra,
})
/** What Claude Code appends to an idle conversation, long after a turn: no timestamp. */
export const HOUSEKEEPING = [
  { type: 'last-prompt', lastPrompt: 'invented prompt' },
  { type: 'custom-title', customTitle: 'invented title' },
  { type: 'agent-name', agentName: 'test-agent' },
  { type: 'mode', mode: 'normal' },
  { type: 'permission-mode', permissionMode: 'default' },
  { type: 'session-owner', owner: 'invented-owner' },
  { type: 'atis-latch', latched: false },
].map(record => JSON.stringify({ ...record, sessionId: TRANSCRIPT_SESSION }))
/** What Claude Code appends when it compacts a conversation, about 250 KB, all at `at`. */
export const compactionRecords = (at: number) => {
  const timestamp = new Date(at).toISOString()
  const record = (fields: object, size: number) => JSON.stringify({
    ...fields, sessionId: TRANSCRIPT_SESSION, timestamp, content: 'x'.repeat(size),
  })
  return [
    record({ type: 'system', subtype: 'compact_boundary' }, 2_000),
    record({ type: 'user', isCompactSummary: true }, 19_000),
    ...[1, 4, 8, 74, 14, 40, 6, 40, 25, 15, 2].map(kb => record({ type: 'attachment' }, kb * 1000)),
    record({ type: 'system', subtype: 'informational' }, 200),
  ]
}
export const writeRecords = (path: string, lines: string[]) => writeFileSync(path, lines.map(line => `${line}\n`).join(''))

// ── Spawn wrapper ─────────────────────────────────────────────────────────────
export const wrapperOptions = (overrides = {}) => ({
  botName: 'agent-1',
  config: { token: 'tok', label: 'agent-1' },
  project: '/srv/app',
  channelDir: '/home/u/.claude/channels/discord-agent-1',
  claudeBin: CLAUDE,
  ownerId: '42',
  lockPath: '/home/u/.claude/discord-sentinel/locks/agent-1.lock',
  resume: { kind: 'fresh' },
  ...overrides,
})

// ── Run directory ─────────────────────────────────────────────────────────────
export const UUID = '0d0dc3f5-cf26-4e5d-8c47-7830a3f792c9'

// The deployed hook script and the daemon have to agree on paths and formats.
export const hasJq = spawnSync('jq', ['--version']).error === undefined

// ── Launching in screen (needs the real `screen` binary) ─────────────────────
export const hasScreen = spawnSync('screen', ['-v']).error === undefined
export const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
export const listed = (screenName: string) =>
  matchScreenSessions(spawnSync('screen', ['-ls']).stdout.toString(), screenName)

// ── Spawning a session (real `screen`, fake claude) ───────────────────────────
export const mode = (path: string) => statSync(path).mode & 0o777

/**
 * Reads a log directory so that a test sees only what was written after
 * `mark()`. Sizes are kept per file: a directory lists its files in no
 * particular order on Linux, so an offset into all of them joined together
 * points at the wrong file as soon as one that is not listed last grows.
 */
export function logsSince(logsDir: () => string) {
  let sizes = new Map<string, number>()
  const files = () => {
    try { return readdirSync(logsDir()).sort().map(f => [f, readFileSync(join(logsDir(), f), 'utf8')] as const) } catch { return [] }
  }
  return {
    mark: () => { sizes = new Map(files().map(([f, text]) => [f, text.length])) },
    read: () => files().map(([f, text]) => text.slice(sizes.get(f) ?? 0)).join(''),
  }
}
export const waitForFile = async (path: string) => {
  for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise(r => setTimeout(r, 50))
  return readFileSync(path, 'utf8')
}
/** The arguments a fake claude recorded. It writes `done` after them. */
export const recordedArgs = async (dir: string) => {
  await waitForFile(join(dir, 'done'))
  return readFileSync(join(dir, 'args'), 'utf8').split('\0').filter(Boolean)
}
export const recordAndStay = (dir: string) =>
  `printf '%s\\0' "$@" > '${dir}/args'\npwd > '${dir}/done'\nexec sleep 30\n`
export const quitAndKill = (screenName: string, pid: number | null) => {
  quitScreen(screenName)
  if (pid) { try { process.kill(pid, 'SIGKILL') } catch {} }
}

// ── Tick decisions ────────────────────────────────────────────────────────────
export const t0 = Date.parse('2026-12-01T00:00:00Z')
export const minute = 60_000
/** A healthy, ready session that needs nothing. */
export const activeBase: TickInput = {
  status: 'active', sessionActive: true, screenMisses: 0, screen: null, autoRecoverRateLimit: true,
  now: t0 + 10 * minute, sessionStartedAt: t0, readyAt: t0 + 5000, notReadyNotified: false,
  expectReady: true, launchedPinned: false, freshRetried: false, wakePending: false,
  transcriptStill: false, turnEndedAt: undefined,
  timeoutHours: 0, idleTimeoutMinutes: 0, sleepRequested: false, newRequested: false, switchRequested: false, noteDue: false, failureHandledAt: 0,
}
export const tick = (overrides: Partial<TickInput>) => decideTick({ ...activeBase, ...overrides })

/** A conversation pinned for the bot, with a usage and a compaction two hours old. */
export function pinConversation(name: string, lines?: string[]) {
  const run = runDirFor(name)
  mkdirSync(run, { recursive: true })
  const transcript = join(run, 't.jsonl')
  const when = new Date(Date.now() - 2 * 3_600_000).toISOString()
  writeFileSync(transcript, (lines ?? [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: when, compactMetadata: { preTokens: 182_000, postTokens: 18_000 } }),
    JSON.stringify({ type: 'assistant', timestamp: when, message: { usage: { input_tokens: 400, cache_read_input_tokens: 30_000 } } }),
  ]).join('\n') + '\n')
  writeFileSync(join(run, 'session.json'), JSON.stringify({ session_id: UUID, transcript_path: transcript }))
  return transcript
}

// ── 2.6: screen captures ───────────────────────────────────────────────────────
/** What captureScreen reads of a screen: hardcopy writes the low byte of each character. */
export const hardcopy = (text: string) =>
  Buffer.from(Array.from(text, c => c.codePointAt(0)! > 0xffff ? 0xfd : c.codePointAt(0)! & 0xff)).toString('utf8')
// Shaped as real captures: the box sits between two rules, the upper one with
// the session's name in it, and a rule arrives as a run of NULs.
export const RULE = '\u2500'.repeat(80)
export const TOP = `${'\u2500'.repeat(57)} bot-test-x \u2500`
export const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
export const MARK = '❯\u00a0'
/** `text` in the prompt box, wrapped as Claude Code does. */
export const box = (text: string, above: string[] = ['⏺ some work', ''], below: string[] = [FOOTER]) => {
  const chars = [...text]
  const rows = Array.from({ length: Math.max(1, Math.ceil(chars.length / 76)) }, (_, i) => chars.slice(i * 76, i * 76 + 76).join(''))
  return hardcopy([...above, TOP, ...rows.map((row, i) => (i ? '  ' : MARK) + row), RULE, ...below].join('\n') + '\n')
}
