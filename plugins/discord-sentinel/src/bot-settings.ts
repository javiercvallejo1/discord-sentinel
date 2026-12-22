// The model and effort of a bot: checking a value and saving it to bots.json.

import { readFileSync, realpathSync } from './external.ts'
import { log } from './log.ts'
import { BOTS_FILE, writePrivateFile } from './paths.ts'

// ── Model and effort ──────────────────────────────────────────────────────────
export type SettingKey = 'model' | 'effort'

const MODEL_RE = /^(?:(?:fable|opus|sonnet|haiku)(?:\[1m\])?|opusplan|claude-[a-z0-9.-]{1,60}(?:\[1m\])?)$/
const EFFORT_RE = /^(?:low|medium|high|xhigh|max)$/

/** What "/model <text>" or "/effort <text>" asks for; null when it is no value. "default" removes the setting. */
export function parseSettingValue(key: SettingKey, text: string): { value: string | null } | null {
  const value = text.trim().toLowerCase()
  if (value === 'default') return { value: null }
  return (key === 'model' ? MODEL_RE : EFFORT_RE).test(value) ? { value } : null
}

/**
 * Change one bot's model or effort in bots.json; null removes it. False, with
 * nothing written, when the file cannot be rewritten with everything else kept.
 */
export function saveBotSetting(botName: string, key: SettingKey, value: string | null, botsFile = BOTS_FILE): boolean {
  const refuse = (why: string) => {
    log(`[${botName}] Could not save ${key} to bots.json: ${why}`)
    return false
  }
  try {
    const target = realpathSync(botsFile)  // A link stays a link
    let inexact = false
    let raw: any
    try {
      raw = JSON.parse(readFileSync(target, 'utf8'), (_, v) => {
        if (Number.isInteger(v) && !Number.isSafeInteger(v)) inexact = true
        return v
      })
    } catch {
      return refuse('it cannot be read as JSON')  // Never the parser's message: it quotes the file
    }
    const isObject = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
    if (!isObject(raw)) return refuse('it is not a JSON object')
    // An unquoted Discord id would be written back as another number.
    if (inexact) return refuse('it holds a number too long to keep; put ids in quotes')
    if (botName === '_config' || !Object.hasOwn(raw, botName) || !isObject(raw[botName])) return refuse('it has no such bot')
    if (value === null) delete raw[botName][key]
    else raw[botName][key] = value
    writePrivateFile(target, JSON.stringify(raw, null, 2) + '\n')
    return true
  } catch (err: any) {
    return refuse(err.code ?? 'the file could not be written')
  }
}
