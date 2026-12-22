// discord-approve.sh: what asks for approval, the answers and the time limits.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { outer, pathWithoutJq, useSentinelDir, standIn } from './test-helpers.ts'
import { USER, APPROVED, runApprove, bash, sent, PUSH } from './discord-approve-test-helpers.ts'

useSentinelDir()

describe('discord-approve.sh', () => {
  for (const [name, env] of [['approved', {}], ['timed out', { FAKE_UP: '[]' }]] as const) {
    test(`every request carries the token on stdin, never as an argument (${name})`, () => {
      const r = runApprove(PUSH, env)
      // send, two reactions, at least one poll, final edit
      expect(r.calls.length).toBeGreaterThanOrEqual(5)
      for (const call of r.calls) {
        expect(call).not.toContain('test-token')
        expect(call).toContain('--config -')
        expect(call).toContain('--max-time 10')
      }
      expect(r.curlStdin).toBe('header = "Authorization: Bot test-token"\n'.repeat(r.calls.length))
    })
  }

  for (const token of ['a b', 'a"b', 'a\\b', 'a\nurl = "http://x"']) {
    test(`blocks without a request on the malformed token ${JSON.stringify(token)}`, () => {
      const r = runApprove(PUSH, { DISCORD_APPROVE_BOT_TOKEN: token })
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('token')
      expect(r.calls).toEqual([])
    })
  }

  test('the request names the keyword that matched', () => {
    const body = sent(runApprove(bash('psql -c "Drop Table users"'), {}, { direct: true }).calls)[0]
    expect(body).toContain('**Matched:** `Drop Table`')
    expect(body).not.toContain('characters')
  })

  test('the request for a file names the keyword that matched', () => {
    const body = sent(runApprove({ tool_name: 'Edit', tool_input: { file_path: '/p/.env' } }).calls)[0]
    expect(body).toContain('**Matched:** `.env`')
  })

  test('a cut command says its full length and why it was flagged', () => {
    const command = `echo ${'a'.repeat(600)}; git push`
    const body = sent(runApprove(bash(command)).calls)[0]
    expect(body).toContain('**Matched:** `git push`')
    expect(body).toContain(`showing the first 500 of ${command.length} characters`)
    expect(body).not.toContain('a'.repeat(501))
  })

  test('a command of exactly 500 characters is not reported as cut', () => {
    const command = `git push ${'a'.repeat(491)}`
    expect(sent(runApprove(bash(command)).calls)[0]).not.toContain('showing the first')
  })

  test('blocks when the send returns no message id', () => {
    const r = runApprove(PUSH, { FAKE_SEND: '{}' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('approval request could not be sent')
    expect(r.calls).toHaveLength(1)
  })

  for (const [name, env] of [
    ['curl fails', { FAKE_SEND: '', FAKE_SEND_EXIT: '7' }],
    ['curl fails after printing an id', { FAKE_SEND_EXIT: '28' }],
    ['the answer is not JSON', { FAKE_SEND: '<html>502</html>' }],
    ['the answer is empty', { FAKE_SEND: '' }],
    ['the answer is an error object', { FAKE_SEND: '{"message":"Missing Access","code":50001}' }],
    ['the id is not a Discord id', { FAKE_SEND: '{"id":"../../x"}' }],
  ] as const) {
    test(`blocks the send when ${name}`, () => {
      const r = runApprove(PUSH, env)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('approval request could not be sent')
    })
  }

  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    test(`${tool} on a sensitive path requests approval`, () => {
      const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path'
      const r = runApprove({ tool_name: tool, tool_input: { [key]: '/p/.env' } })
      expect(r.code).toBe(0)
      expect(sent(r.calls)).toHaveLength(1)
      expect(sent(r.calls)[0]).toContain('/channels/999/messages')
      expect(sent(r.calls)[0]).toContain(tool)
      expect(sent(r.calls)[0]).toContain('/p/.env')
    })
  }

  for (const input of [
    { tool_name: 'Edit', tool_input: { file_path: '/p/src/app.ts' } },
    { tool_name: 'Read', tool_input: { file_path: '/p/.env' } },
    bash('ls -la'),
  ]) {
    test(`${input.tool_name} ${JSON.stringify(input.tool_input)} passes without a request`, () => {
      const r = runApprove(input)
      expect(r.code).toBe(0)
      expect(r.calls).toEqual([])
    })
  }

  for (const command of ['git push origin main', 'psql -c "DROP TABLE users"', 'echo ok\nrm -rf build',
    'git push\n' + 'echo filler\n'.repeat(20000)]) {
    test(`Bash ${JSON.stringify(command.slice(0, 30))} (${command.length} chars) requests approval`, () => {
      const r = runApprove(bash(command))
      expect(r.code).toBe(0)
      expect(sent(r.calls)).toHaveLength(1)
    })
  }

  test('a rejection blocks, with the reason on stderr', () => {
    const r = runApprove(PUSH, { FAKE_UP: '[]', FAKE_DOWN: APPROVED })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('rejected')
    expect(r.stdout).toBe('')
  })

  test('a failing message edit changes neither outcome', () => {
    expect(runApprove(PUSH, { FAKE_EDIT_EXIT: '7' }).code).toBe(0)
    expect(runApprove(PUSH, { FAKE_EDIT_EXIT: '7', FAKE_UP: '[]', FAKE_DOWN: APPROVED }).code).toBe(2)
  })

  for (const [name, env] of [
    ['nobody reacts', { FAKE_UP: '[]' }],
    ['someone else reacts', { FAKE_UP: '[{"id":"1"}]' }],
    ['the poll returns nothing', { FAKE_UP: '', FAKE_DOWN: '' }],
    ['the poll returns an error object', { FAKE_UP: `{"id":"${USER}"}` }],
    ['the poll fails', { FAKE_UP: '', FAKE_DOWN: '', FAKE_POLL_EXIT: '7' }],
    ['the timeout is not a number', { DISCORD_APPROVE_TIMEOUT: 'soon', DISCORD_APPROVE_USER_ID: '1' }],
  ] as const) {
    test(`blocks when ${name}`, () => {
      const r = runApprove(PUSH, env)
      expect(r.code).toBe(2)
      expect(r.stderr).not.toBe('')
    })
  }

  test('slow answers from Discord count against the timeout', () => {
    const r = runApprove(PUSH, { FAKE_UP: '[]', FAKE_POLL_SLEEP: '1', DISCORD_APPROVE_TIMEOUT: '2' })
    expect(r.code).toBe(2)
    expect(r.calls.filter(c => c.includes('/reactions/') && !c.includes('-X PUT'))).toHaveLength(2)
  }, 20_000)

  const autoRejects = (calls: string[]) => sent(calls)[0].match(/Auto-rejects in (\d+)s/)?.[1]

  for (const [given, used] of [
    ['9999', '240'], ['241', '240'], ['1000', '240'], ['99999999999999999999', '240'],
    ['240', '240'], ['30', '30'],
  ]) {
    test(`a timeout of ${given} waits at most ${used}s`, () => {
      const r = runApprove(PUSH, { DISCORD_APPROVE_TIMEOUT: given })
      expect(r.code).toBe(0)
      expect(autoRejects(r.calls)).toBe(used)
    })
  }

  test('a long poll interval is capped, so one wait cannot outlast the hook', () => {
    const slept = join(outer, 'sleep.log')
    const fakeBin = join(outer, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    standIn(join(fakeBin, 'sleep'), `#!/bin/bash\necho "$1" >>"\${0%/*}/../sleep.log"\n`)
    const r = runApprove(PUSH, { DISCORD_APPROVE_POLL_INTERVAL: '1000' })
    expect(r.code).toBe(0)
    expect(readFileSync(slept, 'utf8')).toBe('10\n')
  })

  test('a zero poll interval still ends', () => {
    const r = runApprove(PUSH, { FAKE_UP: '[]', DISCORD_APPROVE_POLL_INTERVAL: '0' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('timed out')
  }, 20_000)

  for (const [name, input] of [
    ['malformed input', 'not json {'],
    ['empty input', ''],
    ['no tool name', '{}'],
    ['a Bash call without a command', '{"tool_name":"Bash","tool_input":{}}'],
    ['an Edit call without a path', '{"tool_name":"Edit","tool_input":{}}'],
  ]) {
    test(`blocks on ${name}`, () => {
      const r = runApprove(input)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('blocked')
      expect(r.calls).toEqual([])
    })
  }

  test('blocks when jq is missing', () => {
    const r = runApprove(bash('ls -la'), {}, { path: pathWithoutJq() })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('jq')
    expect(r.calls).toEqual([])
  })
})
