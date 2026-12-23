// discord-approve.sh: the bot's own commands that pass without approval.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { outer, dir, deployHook, runHook, startInput, useSentinelDir } from './test-helpers.ts'
import { runApprove, bash, sent } from './discord-approve-test-helpers.ts'

useSentinelDir()

describe('discord-approve.sh', () => {
  for (const word of ['sleep', 'new', 'continue']) describe(`the bot's own ${word} command`, () => {
    const SLEEPER = 'test-salesforce'
    const asBot = { DISCORD_BOT_NAME: SLEEPER }
    const sleepCommand = () => `touch '${dir}/run/${SLEEPER}/${word}'`

    for (const [name, wrap] of [
      ['exactly', (c: string) => c],
      ['with surrounding whitespace', (c: string) => `  \t${c} \n\n`],
    ] as const) {
      test(`passes without a request when given ${name}`, () => {
        const r = runApprove(bash(wrap(sleepCommand())), asBot)
        expect(r.code).toBe(0)
        expect(r.calls).toEqual([])
      })
    }

    for (const [name, wrap] of [
      ['a second command follows', (c: string) => `${c}; rm -rf /tmp/x`],
      ['a second line follows', (c: string) => `${c}\ngit push`],
      ['a command precedes', (c: string) => `rm -rf /tmp/x; ${c}`],
      ['another file is added', (c: string) => `${c} /tmp/force`],
      ['it targets another bot', (c: string) => c.replace(SLEEPER, 'test-force-other')],
      ['padding hides a second command', (c: string) => `${c}${' '.repeat(5000)}; reboot`],
    ] as const) {
      test(`still requests approval when ${name}`, () => {
        const r = runApprove(bash(wrap(sleepCommand())), asBot)
        expect(sent(r.calls)).toHaveLength(1)
      })
    }

    for (const [name, botName] of [['unset', ''], ['invalid', '../run/test-salesforce']]) {
      test(`there is no exemption when DISCORD_BOT_NAME is ${name}`, () => {
        const command = botName ? `touch '${dir}/run/${botName}/${word}'` : sleepCommand()
        const r = runApprove(bash(command), { DISCORD_BOT_NAME: botName })
        expect(sent(r.calls)).toHaveLength(1)
      })
    }

    test('matches what bot-hook.sh prints, even with an apostrophe in the directory', () => {
      const odd = join(outer, "o'brien force")
      deployHook(odd)
      const hook = runHook(['session-start', SLEEPER], startInput('resume'), { sentinelDir: odd })
      const command = [...hook.stdout.matchAll(/run exactly: (.*)$/gm)].map(m => m[1]).find(c => c.endsWith(`/${word}'`))!
      const r = runApprove(bash(command), asBot, { sentinelDir: odd })
      expect(r.code).toBe(0)
      expect(r.calls).toEqual([])
    })
  })

  test('a directory with many apostrophes still gets its commands through', () => {
    // Each apostrophe is four characters in the quoted command.
    const odd = join(outer, "q'".repeat(120) + 'dir')
    deployHook(odd)
    const hook = runHook(['session-start', 'test-salesforce'], startInput('resume'), { sentinelDir: odd })
    for (const word of ['sleep', 'new']) {
      const command = [...hook.stdout.matchAll(/run exactly: (.*)$/gm)].map(m => m[1]).find(c => c.endsWith(`/${word}'`))!
      const r = runApprove(bash(command), { DISCORD_BOT_NAME: 'test-salesforce' }, { sentinelDir: odd })
      expect([word, r.code, r.calls]).toEqual([word, 0, []])
    }
  })

  // The exemption trims [:space:], which holds \r, \v and \f; bash treats only
  // space, tab and newline as blanks, so these run as a different command (they
  // touch a file named "new\r"). Not exact, so not exempt.
  describe('whitespace the shell does not ignore is not trimmed', () => {
    for (const [name, wrap] of [
      ['a trailing carriage return', (c: string) => `${c}\r`],
      ['a trailing form feed', (c: string) => `${c}\f`],
      ['a trailing vertical tab', (c: string) => `${c}\v`],
      ['a leading carriage return', (c: string) => `\r${c}`],
    ] as const) {
      test(`${name} is not the exempt command`, () => {
        const command = wrap(`touch '${dir}/run/test-salesforce/new'`)
        const r = runApprove(bash(command), { DISCORD_BOT_NAME: 'test-salesforce' })
        expect(sent(r.calls)).toHaveLength(1)
      })
    }
  })

  describe('the exempt commands are exact strings', () => {
    const BOTNAME = 'test-salesforce'
    const asBot = { DISCORD_BOT_NAME: BOTNAME }
    for (const [name, command] of [
      ['a longer word', () => `touch '${dir}/run/${BOTNAME}/newer'`],
      ['a shorter word', () => `touch '${dir}/run/${BOTNAME}/ne'`],
      ['a subfolder', () => `touch '${dir}/run/${BOTNAME}/new/x'`],
      ['a glob', () => `touch '${dir}/run/${BOTNAME}/*'`],
      ['a pattern for the word', () => `touch '${dir}/run/${BOTNAME}/{new,sleep}'`],
      ['both files in one command', () => `touch '${dir}/run/${BOTNAME}/new' '${dir}/run/${BOTNAME}/sleep'`],
      ['another word', () => `touch '${dir}/run/${BOTNAME}/ready'`],
      ['rm instead of touch', () => `rm '${dir}/run/${BOTNAME}/new'`],
      ['continued', () => `touch '${dir}/run/${BOTNAME}/continued'`],
      ['continue cut short', () => `touch '${dir}/run/${BOTNAME}/continu'`],
      ['something under continue', () => `touch '${dir}/run/${BOTNAME}/continue/x'`],
      ['a second command after continue', () => `touch '${dir}/run/${BOTNAME}/continue'; ls`],
      ['a second file after continue', () => `touch '${dir}/run/${BOTNAME}/continue' x`],
      ["another bot's continue", () => `touch '${dir}/run/test-other-force/continue'`],
    ] as const) {
      test(`${name} is not exempt (it still matches the keyword rules where it should)`, () => {
        const r = runApprove(bash(command()), asBot)
        // None of these may pass as an exempt command: the keyword "force" in the
        // bot's name makes every one of them a request.
        expect(sent(r.calls)).toHaveLength(1)
      })
    }
  })
})
