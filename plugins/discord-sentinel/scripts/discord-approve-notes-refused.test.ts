// discord-approve.sh: what looks like a note command and still asks.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { runApprove, bash, sent, NOTER, asBot, note, set } from './discord-approve-test-helpers.ts'
import { outer, dir, deployHook, runHook, startInput, useSentinelDir } from './test-helpers.ts'

useSentinelDir()

describe('discord-approve.sh', () => {
  describe("the bot's own note commands", () => {
    for (const [name, command] of [
      ['a second command', () => `${set('x')}; rm -rf x`],
      ['a second command after --list', () => `${note()} --list; rm -rf x`],
      ['a second command after --cancel all', () => `${note()} --cancel all && git push`],
      ['a command before', () => `rm -rf x; ${note()} --list`],
      ['a second line', () => `${note()} --list\ngit push`],
      ['a redirection', () => `${set('x')} > force`],
      ['command substitution after', () => `${set('x')} $(rm -rf x)`],
      ['command substitution in the text', () => set('$(rm -rf x)')],
      ['a variable in the text', () => set('cost $5 force')],
      ['backticks in the text', () => set('`reboot`')],
      ['a backslash in the text', () => set('force \\ x')],
      ['a quote in the text', () => set("it's forced")],
      ['a quote that closes and reopens', () => set("a'; rm -rf x; echo 'b")],
      ['two quoted words as the text', () => set("force' 'x")],
      ['a newline in the text', () => set('force\nx')],
      ['a carriage return in the text', () => set('force\rx')],
      ['a tab in the text', () => set('force\tx')],
      ['an escape character in the text', () => set('force\u001bx')],
      ['a delete character in the text', () => set('force\u007fx')],
      ['an empty text', () => set('')],
      ['a text over the length limit', () => set('a'.repeat(9000))],
      ['an unquoted text', () => `${note()} '+30m' --from-bot force`],
      ['an unquoted time', () => `${note()} +30m --from-bot 'x'`],
      ['a time out of the grammar', () => set('x', '+1s')],
      ['a time too far ahead', () => set('x', '+31d')],
      ['a time with a command', () => set('x', '$(reboot)')],
      ['an impossible time of day', () => set('x', '24:00')],
      ['a one-digit minute', () => set('x', '9:0')],
      ['a three-digit hour', () => set('x', '009:00')],
      ['a padded relative time', () => set('x', '+05m')],
      ['no --from-bot', () => `${note()} '+30m' 'x'`],
      ['--origin', () => `${note()} now --origin 'x' 'force'`],
      ['--origin after --from-bot', () => `${note()} 'now' --from-bot --origin 'x' 'force'`],
      ['the text from standard input', () => `${note()} 'now' --from-bot -`],
      ['--cancel of one id', () => `${note()} --cancel 0000000000001-0000000a`],
      ['--list with more', () => `${note()} --list x`],
      ['another bot', () => `'${dir}/note' 'test-other-force' --list`],
      ["another bot's follow-up", () => `'${dir}/note' 'test-other-force' 'now' --from-bot 'x'`],
      ['another path', () => `'${dir}/x/note' '${NOTER}' --list`],
      ['a path that climbs', () => `'${dir}/../s/note' '${NOTER}' --list`],
      ['another script', () => `'${dir}/note.sh' '${NOTER}' --list`],
      ['an unquoted path', () => `${dir}/note ${NOTER} --list`],
      ['an environment setting in front', () => `SENTINEL_DIR=/tmp/x ${note()} --list`],
      ['two spaces', () => `${note()}  --list`],
    ] as const) {
      test(`still requests approval with ${name}`, () => {
        // The keyword is added where the case itself holds none.
        const r = runApprove(bash(command()), asBot)
        expect(sent(r.calls)).toHaveLength(1)
      })
    }

    test('there is no exemption without a bot name', () => {
      expect(sent(runApprove(bash(set('force'))).calls)).toHaveLength(1)
    })

    test('matches what bot-hook.sh prints, even with an apostrophe in the directory', () => {
      const odd = join(outer, "o'brien force")
      deployHook(odd)
      const printed = runHook(['session-start', NOTER], startInput('resume'), { sentinelDir: odd }).stdout
      const prefix = printed.match(/at a later time, run exactly: (.*?) '<when>'/)![1]
      for (const command of [`${prefix} --list`, `${prefix} --cancel all`, `${prefix} '15:00' --from-bot 'force it'`]) {
        const r = runApprove(bash(command), asBot, { sentinelDir: odd })
        expect([command, r.code, r.calls]).toEqual([command, 0, []])
      }
    })
  })
})
