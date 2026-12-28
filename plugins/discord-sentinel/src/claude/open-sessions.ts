// The owner's own open Claude Code sessions: listing them, and what their transcripts say.

import { execFile } from 'child_process'
import { closeSync, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { isAbsolute, join } from 'path'
import { log } from '../log.ts'
import { LOCKS_DIR } from '../paths.ts'
import { readPid } from '../locks.ts'
import { renderMessage, spanText } from '../messages.ts'
import { projectSessionsDir, UUID_RE } from './conversation.ts'
import { SESSION_ENV_VARS, resolveClaudeBin } from './launch.ts'
import { TRANSCRIPT_TAIL_WINDOWS } from './transcript.ts'

const LIST_MAX = 15
const LIST_CHARS = 1900  // Discord cuts a message at 2000
const LAST_WORDS_CHARS = 120
const LIST_KEPT_MS = 60 * 60_000
const LAST_WORDS_KEPT = 20_000  // Code points of the last thing said that are kept
const AGENTS_TIMEOUT_MS = 10_000
const AGENTS_MAX_BYTES = 8 * 1024 * 1024

export type SessionState = 'busy' | 'idle' | 'waiting'

/** One of the owner's open sessions, as `claude agents --json` and its transcript say. */
export interface OpenSession {
  pid: number
  name: string
  cwd: string
  sessionId: string
  state: SessionState
  waitingFor?: string
  transcriptPath: string
  lastTurnAt: number
  lastWords: string  // What it said last, whole
  question?: string  // An open question dialog: the question and its options
}

/** What the tail of a transcript says. A field is absent when it was not found. */
export interface TranscriptTail {
  lastTurnAt?: number  // Its newest assistant or user record
  lastWords?: string  // The text of its newest assistant record that has any
  question?: string  // An AskUserQuestion nothing has answered yet: the question and its options
  permissionMode?: string  // The newest permission-mode record
}

/** `claude agents --json`: its output, or a throw. Tests replace it. */
export type AgentsRun = () => Promise<string>

export interface SessionsDeps {
  runAgents: AgentsRun
  botPids: () => Set<number>  // Sessions of the bots: never the owner's
  tmpDirs: string[]
  claudeDir?: string
  now: () => number
}

const runClaudeAgents: AgentsRun = () => new Promise((resolve, reject) => {
  const env = { ...process.env }
  for (const name of SESSION_ENV_VARS) delete env[name]
  execFile(resolveClaudeBin(), ['agents', '--json'], { timeout: AGENTS_TIMEOUT_MS, maxBuffer: AGENTS_MAX_BYTES, env }, (err, stdout) => err ? reject(err) : resolve(stdout))
})

/** The pids in the bots' locks. */
function lockedPids(): Set<number> {
  const pids = new Set<number>()
  try {
    for (const name of readdirSync(LOCKS_DIR)) {
      const pid = name.endsWith('.lock') ? readPid(join(LOCKS_DIR, name)) : null
      if (pid !== null) pids.add(pid)
    }
  } catch {}
  return pids
}

export const defaultSessionsDeps = (): SessionsDeps => ({
  runAgents: runClaudeAgents,
  botPids: lockedPids,
  tmpDirs: ['/tmp', '/private/tmp', '/var/folders', tmpdir()],
  now: Date.now,
})

// ── What a transcript says ─────────────────────────────────────────────────────
const textOf = (record: any): string | undefined => {
  const blocks = record?.message?.content
  if (!Array.isArray(blocks)) return undefined
  const parts = blocks.filter((b: any) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim()).map((b: any) => b.text.trim())
  return parts.length ? parts.join('\n') : undefined
}

/** The question and options of an AskUserQuestion block, as plain lines. */
function questionOf(record: any): string | undefined {
  const blocks = record?.message?.content
  if (!Array.isArray(blocks)) return undefined
  const lines: string[] = []
  for (const block of blocks) {
    if (block?.type !== 'tool_use' || block.name !== 'AskUserQuestion' || !Array.isArray(block.input?.questions)) continue
    for (const q of block.input.questions) {
      if (typeof q?.question !== 'string') continue
      lines.push(q.question)
      const options = Array.isArray(q.options) ? q.options : []
      options.forEach((o: any, i: number) => {
        if (typeof o?.label !== 'string') return
        lines.push(`${i + 1}. ${o.label}${typeof o.description === 'string' && o.description ? `: ${o.description}` : ''}`)
      })
    }
  }
  return lines.length ? lines.join('\n') : undefined
}

const tailOf = (lines: string[]): TranscriptTail => {
  const tail: TranscriptTail = {}
  let answered = false  // A user record is newer than whatever is found from here on
  for (let i = lines.length - 1; i >= 0; i--) {
    let record: any
    try { record = JSON.parse(lines[i]) } catch { continue }
    if (record?.type === 'permission-mode' && tail.permissionMode === undefined && typeof record.permissionMode === 'string') {
      tail.permissionMode = record.permissionMode
      continue
    }
    const at = typeof record?.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
    if (record?.type === 'user' && record.isMeta !== true && !Number.isNaN(at)) {
      tail.lastTurnAt ??= at
      answered = true
    } else if (record?.type === 'assistant' && record.isSidechain !== true) {
      if (!Number.isNaN(at)) tail.lastTurnAt ??= at
      const words = textOf(record)
      if (words && tail.lastWords === undefined) tail.lastWords = Array.from(words).slice(-LAST_WORDS_KEPT).join('')
      if (!answered && tail.question === undefined) tail.question = questionOf(record)
    }
  }
  return tail
}

/** The newest turn, words, open question and permission mode, read from the end in growing windows. */
export function readTranscriptTail(path: string): TranscriptTail {
  let tail: TranscriptTail = {}
  try {
    const fd = openSync(path, 'r')
    try {
      const { size } = fstatSync(fd)
      for (const window of TRANSCRIPT_TAIL_WINDOWS) {
        const start = Math.max(0, size - window)
        const buffer = Buffer.alloc(size - start)
        const read = readSync(fd, buffer, 0, buffer.length, start)
        const lines = buffer.toString('utf8', 0, read).split('\n')
        if (start > 0) lines.shift()  // The read began inside it
        tail = tailOf(lines)
        if (start === 0 || (tail.lastTurnAt !== undefined && tail.lastWords !== undefined && tail.permissionMode !== undefined)) break
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    return {}
  }
  return tail
}

const HEAD_BYTES = 64 * 1024

/** A helper of an agent team has its own terminal: its first records name it and its team. `agentName` alone is the name of any session. One that leads helpers names them further on. */
export function isHelperTranscript(path: string): boolean {
  try {
    const fd = openSync(path, 'r')
    try {
      const buffer = Buffer.alloc(HEAD_BYTES)
      const read = readSync(fd, buffer, 0, HEAD_BYTES, 0)
      const lines = buffer.toString('utf8', 0, read).split('\n')
      if (read === HEAD_BYTES) lines.pop()  // Cut inside it
      for (const line of lines) {
        try {
          const record = JSON.parse(line)
          if (typeof record?.agentName === 'string' && typeof record.teamName === 'string') return true
        } catch {}
      }
    } finally {
      closeSync(fd)
    }
  } catch {}
  return false
}

// ── Listing ────────────────────────────────────────────────────────────────────
export type Listing = { ok: true; sessions: OpenSession[] } | { ok: false; reason: 'unusable' }

const realPath = (path: string) => { try { return realpathSync(path) } catch { return path } }
const isDir = (path: string) => { try { return statSync(path).isDirectory() } catch { return false } }
const under = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

/** The owner's open sessions that someone can take over: idle or waiting first, newest first, then the busy ones. `limit` cuts the list; a take looks at all of it. */
export async function listOpenSessions(deps: SessionsDeps = defaultSessionsDeps(), limit = LIST_MAX): Promise<Listing> {
  let entries: unknown
  try {
    entries = JSON.parse(await deps.runAgents())
  } catch {
    return { ok: false, reason: 'unusable' }
  }
  if (!Array.isArray(entries)) return { ok: false, reason: 'unusable' }

  const bots = deps.botPids()
  const temporary = deps.tmpDirs.flatMap(dir => [dir, realPath(dir)])
  const sessions: OpenSession[] = []
  for (const e of entries as any[]) {
    if (!e || typeof e !== 'object' || e.kind !== 'interactive') continue
    const { pid, cwd, sessionId, name } = e
    if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) continue
    if (e.status !== 'busy' && e.status !== 'idle' && e.status !== 'waiting') continue
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || !isDir(cwd)) continue
    if (typeof pid !== 'number' || bots.has(pid)) continue
    const label = typeof name === 'string' ? name : ''
    if (label.startsWith('bot-')) continue
    const real = realPath(cwd)
    if (temporary.some(dir => under(cwd, dir) || under(real, dir))) continue
    const transcriptPath = join(projectSessionsDir(cwd, deps.claudeDir), `${sessionId}.jsonl`)
    let mtime: number
    try {
      const info = statSync(transcriptPath)
      if (!info.isFile()) continue
      mtime = info.mtimeMs
    } catch { continue }
    if (isHelperTranscript(transcriptPath)) continue
    const tail = readTranscriptTail(transcriptPath)
    sessions.push({
      pid, name: label, cwd, sessionId, state: e.status, transcriptPath,
      ...(typeof e.waitingFor === 'string' && e.waitingFor ? { waitingFor: e.waitingFor } : {}),
      lastTurnAt: tail.lastTurnAt ?? mtime,
      lastWords: tail.lastWords ?? '',
      ...(e.status === 'waiting' && tail.question ? { question: tail.question } : {}),
    })
  }
  const rank = (s: OpenSession) => s.state === 'busy' ? 1 : 0
  sessions.sort((a, b) => rank(a) - rank(b) || b.lastTurnAt - a.lastTurnAt)
  return { ok: true, sessions: sessions.slice(0, limit) }
}

// ── The answer ────────────────────────────────────────────────────────────────
let warned = false  // The log line about an unusable `claude agents` is written once
const lists = new Map<string, { at: number; ids: string[] }>()

/** The session ids of the list this bot last sent, in number order; undefined when there is none or it is over an hour old. */
export function sessionNumbers(botName: string, now = Date.now()): string[] | undefined {
  const list = lists.get(botName)
  return list && now - list.at <= LIST_KEPT_MS ? list.ids : undefined
}

/** Forget this bot's list: its numbers mean nothing any more. */
export function forgetSessionList(botName: string) {
  lists.delete(botName)
}

/** Keep `ids` as this bot's list. */
export function rememberSessionList(botName: string, ids: string[], now = Date.now()) {
  lists.set(botName, { at: now, ids })
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const cut = (text: string, max: number) => {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}
const lastParts = (cwd: string) => cwd.split('/').filter(Boolean).slice(-2).join('/')

const stateText = (s: OpenSession, now: number) => {
  const word = s.state === 'busy' ? 'working' : s.state === 'waiting' ? `waiting${s.waitingFor ? ` (${oneLine(s.waitingFor)})` : ''}` : 'idle'
  return `${word} ${spanText(now - s.lastTurnAt)}`
}

/** One line of the list. */
export function sessionLine(number: number, s: OpenSession, now: number): string {
  const words = oneLine(s.question ?? s.lastWords)
  const parts = [`${number}. **${cut(oneLine(s.name) || 'unnamed', 40)}**`, `\`${cut(oneLine(lastParts(s.cwd)), 40)}\``, stateText(s, now)]
  if (words) parts.push(`"${cut(words, LAST_WORDS_CHARS)}"`)
  return parts.join(' · ')
}

/** The answer to /sessions: the list, which is also what /take numbers refer to. */
export async function sessionsAnswer(botName: string, deps: SessionsDeps = defaultSessionsDeps(), seen?: Listing): Promise<string> {
  const listing = seen ?? await listOpenSessions(deps)
  if (!listing.ok) {
    if (!warned) log('claude agents gave nothing usable — /sessions cannot list sessions (needs a newer Claude Code)')
    warned = true
    return renderMessage('sessions_unavailable', {})
  }
  const now = deps.now()
  const header = renderMessage('sessions_header', {})
  const footer = renderMessage('sessions_footer', {})
  const lines: string[] = []
  let used = header.length + footer.length + 2
  for (const [i, s] of listing.sessions.entries()) {
    const line = sessionLine(i + 1, s, now)
    if (used + line.length + 1 > LIST_CHARS) break
    lines.push(line)
    used += line.length + 1
  }
  rememberSessionList(botName, listing.sessions.slice(0, lines.length).map(s => s.sessionId), now)
  if (!lines.length) return renderMessage('sessions_none', {})
  return [header, ...lines, footer].join('\n')
}

const NOTICE_WORDS = 600

/** What the owner is told when a session starts waiting: where it is, the end of what it said, and the /take for it. */
export function sessionNotice(number: number, s: OpenSession, now: number): string {
  const text = (s.question ?? s.lastWords).trim()
  const words = Array.from(text).slice(-NOTICE_WORDS)
  const said = words.length ? `\n${(Array.from(text).length > NOTICE_WORDS ? `…${words.join('')}` : words.join('')).split('\n').map(l => `> ${l}`).join('\n')}` : ''
  const head = `🔔 **${cut(oneLine(s.name) || 'unnamed', 40)}** · \`${cut(oneLine(lastParts(s.cwd)), 40)}\` · ${stateText(s, now)}`
  return `${head}${said}\nSend **/take ${number}** to carry on with a copy of it here.`
}

/** The session ids of the list, plus `id` at the end when it is not there; its number. Keeps the list. */
export function numberFor(botName: string, id: string, now = Date.now()): number {
  const ids = [...(sessionNumbers(botName, now) ?? [])]
  let at = ids.indexOf(id)
  if (at < 0) { ids.push(id); at = ids.length - 1 }
  rememberSessionList(botName, ids, now)
  return at + 1
}
