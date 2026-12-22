// What the discord-approve.sh tests share: a stand-in curl and the way to run the hook.
import { beforeEach, expect } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { outer, dir, standIn } from './test-helpers.ts'

// ── discord-approve.sh ──────────────────────────────────────────────────────

export const USER = '4242'
export const APPROVED = JSON.stringify([{ id: USER }])

// Records every call and answers from the environment, by kind of request.
export const FAKE_CURL = `#!/bin/bash
printf 'CALL %s\\n' "$*" >>"$FAKE_CURL_LOG"
case "$*" in *"--config -"*) cat >>"$FAKE_CURL_LOG.stdin" ;; esac
case "$*" in
  *"-X POST"*) printf '%s' "$FAKE_SEND"; exit "\${FAKE_SEND_EXIT:-0}" ;;
  *"-X PUT"* | *"-X PATCH"*) exit "\${FAKE_EDIT_EXIT:-0}" ;;
  *%F0%9F%91%8D*) [ -z "$FAKE_POLL_SLEEP" ] || sleep "$FAKE_POLL_SLEEP"; printf '%s' "$FAKE_UP"; exit "\${FAKE_POLL_EXIT:-0}" ;;
  *%F0%9F%91%8E*) [ -z "$FAKE_POLL_SLEEP" ] || sleep "$FAKE_POLL_SLEEP"; printf '%s' "$FAKE_DOWN"; exit "\${FAKE_POLL_EXIT:-0}" ;;
esac
exit 99
`
export function runApprove(stdin: unknown, env: Record<string, string> = {},
  opts: { path?: string; sentinelDir?: string; direct?: boolean } = {}) {
  const sentinelDir = opts.sentinelDir ?? dir
  const script = join(sentinelDir, 'discord-approve.sh')
  copyFileSync(join(import.meta.dir, 'discord-approve.sh'), script)
  chmodSync(script, 0o755)
  const fakeBin = join(outer, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  standIn(join(fakeBin, 'curl'), FAKE_CURL)
  const log = join(outer, 'curl.log')
  rmSync(log, { force: true })
  rmSync(`${log}.stdin`, { force: true })
  // One test runs it directly, for the shebang and the mode.
  const r = Bun.spawnSync(opts.direct ? [script] : ['/bin/bash', script], {
    stdin: Buffer.from(typeof stdin === 'string' ? stdin : JSON.stringify(stdin)),
    env: {
      PATH: `${fakeBin}:${opts.path ?? process.env.PATH ?? ''}`,
      HOME: dir,
      FAKE_CURL_LOG: log,
      FAKE_SEND: '{"id":"111"}',
      FAKE_UP: APPROVED,
      FAKE_DOWN: '[]',
      DISCORD_APPROVE_BOT_TOKEN: 'test-token',
      DISCORD_APPROVE_CHANNEL_ID: '999',
      DISCORD_APPROVE_USER_ID: USER,
      DISCORD_APPROVE_TIMEOUT: '1',
      DISCORD_APPROVE_POLL_INTERVAL: '1',
      ...env,
    },
    cwd: dir,
    timeout: 15_000, // a hang guard, well above the ~3 s the slowest case needs
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8').split(/^CALL /m).filter(Boolean) : []
  const curlStdin = existsSync(`${log}.stdin`) ? readFileSync(`${log}.stdin`, 'utf8') : ''
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(), calls, curlStdin }
}

export const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })
export const sent = (calls: string[]) => calls.filter(c => c.includes('-X POST'))
export const PUSH = bash('git push origin main')

// The project switch command.
export const BOTN = 'test-salesforce'  // "force" makes every command that is not exempt a request
export const asBot = { DISCORD_BOT_NAME: BOTN }
export const runBot = () => join(dir, 'run', BOTN)
export const listFile = () => join(runBot(), 'projects.txt')
export const writeList = (text: string | Buffer) => {
  mkdirSync(runBot(), { recursive: true })
  writeFileSync(listFile(), text)
}
export const switchCommand = (name: string, base = dir, bot = BOTN) => `touch '${base}/run/${bot}/switch/${name}'`
export const outcome = (command: string, env: Record<string, string> = asBot, opts: { sentinelDir?: string } = {}) => {
  const r = runApprove(bash(command), env, opts)
  return { code: r.code, requests: sent(r.calls).length }
}
export const passes = (command: string) => expect(outcome(command)).toEqual({ code: 0, requests: 0 })
export const asks = (command: string) => expect(outcome(command)).toEqual({ code: 0, requests: 1 })
export const useProjectList = () => beforeEach(() => writeList('alpha\nbeta\ndefault\n'))

// The bot's own note commands.
// "force" in the name makes anything that is not exempt a request.
export const NOTER = 'test-salesforce'
export const note = () => `'${dir}/note' '${NOTER}'`
export const set = (text: string, when = '+30m') => `${note()} '${when}' --from-bot '${text}'`
