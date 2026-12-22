// discord-approve.sh: the bot's own note commands that pass, and a missing setting.
import { describe, expect, test } from 'bun:test'
import { runApprove, bash, PUSH, asBot, note, set } from './discord-approve-test-helpers.ts'
import { useSentinelDir } from './test-helpers.ts'

useSentinelDir()

describe('discord-approve.sh', () => {
  describe("the bot's own note commands", () => {
    for (const [name, command] of [
      ['--list', () => `${note()} --list`],
      ['--cancel all', () => `${note()} --cancel all`],
      ['--list with surrounding blanks', () => `  \t${note()} --list \n`],
      ['a follow-up that holds keywords', () => set('git push --force; rm -rf x && reboot | "y" > z (año 😀) *')],
      ['a follow-up due now', () => set('force', 'now')],
      ['a follow-up at a time of day', () => set('force', '23:59')],
      ['a follow-up at a one-digit hour', () => set('force', '9:00')],
      ['a follow-up just after midnight', () => set('force', '0:05')],
      ['a follow-up in hours', () => set('force', '+2h')],
      ['a follow-up in 30 days', () => set('force', '+30d')],
      ['a long follow-up', () => set('force '.repeat(333))],
      ['2000 four-byte characters', () => set('😀'.repeat(2000))],
    ] as const) {
      test(`${name} passes without a request`, () => {
        const r = runApprove(bash(command()), asBot)
        expect(r.code).toBe(0)
        expect(r.calls).toEqual([])
      })
    }

    test('v242b a repeating note in the documented form passes', () => {
      for (const every of ['day', 'weekday']) {
        const r = runApprove(bash(`${note()} '08:00' --from-bot --every ${every} 'force'`), asBot)
        expect([r.code, r.calls]).toEqual([0, []])
      }
    })

    for (const rest of [
      `'+30m' --from-bot --every day 'force'`, `'now' --from-bot --every day 'force'`,
      `'08:00' --from-bot --every month 'force'`, `'08:00' --from-bot --every day; rm -rf x 'force'`,
      `'08:00' --from-bot --every 'force'`,
    ]) {
      test(`v242b asks about ${rest}`, () => {
        expect(runApprove(bash(`${note()} ${rest}`), asBot).calls).not.toEqual([])
      }, 15_000)
    }
  })

  for (const unset of ['DISCORD_APPROVE_BOT_TOKEN', 'DISCORD_APPROVE_CHANNEL_ID', 'DISCORD_APPROVE_USER_ID']) {
    test(`stays inert without ${unset}`, () => {
      const r = runApprove(PUSH, { [unset]: '' })
      expect(r.code).toBe(0)
      expect(r.calls).toEqual([])
    })
  }
})
