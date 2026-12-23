// discord-approve.sh: the project switch command and what the list file may hold.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  runApprove,
  bash,
  BOTN,
  asBot,
  listFile,
  writeList,
  switchCommand,
  outcome,
  passes,
  asks,
  useProjectList,
} from './discord-approve-test-helpers.ts'
import { outer, dir, deployHook, runHook, startInput, useSentinelDir } from './test-helpers.ts'

useSentinelDir()

describe('discord-approve.sh', () => {
  describe('the switch command is exempt only for a project the bot lists', () => {
    useProjectList()

    describe('names the file lists that are not valid names', () => {
      const bad = ['Alpha', 'a b', 'a;b', '-x', '_x', 'x'.repeat(33), '../x', '..', '.', 'a.b', 'ünï']
      for (const name of bad) {
        test(`${JSON.stringify(name)} stays a request even when listed`, () => {
          writeList(`${name}\nalpha\n`)
          asks(switchCommand(name))
          passes(switchCommand('alpha'))
        })
      }

      test('a name of 32 characters passes, 33 does not', () => {
        writeList(`${'a'.repeat(32)}\n${'b'.repeat(33)}\n`)
        passes(switchCommand('a'.repeat(32)))
        asks(switchCommand('b'.repeat(33)))
      })

      test('a line that holds a path, a quote or a command exempts nothing but the listed names', () => {
        writeList(`/etc/passwd\nalpha' x\n$(touch pwned)\n'; rm -rf /\nalpha\n`)
        passes(switchCommand('alpha'))
        asks(switchCommand("alpha' x"))
        asks(`touch '${dir}/run/${BOTN}/switch/alpha' x`)
        expect(existsSync(join(dir, 'pwned'))).toBe(false)
      })

      test('CRLF lines do not match: the exact line is "alpha\\r"', () => {
        writeList('alpha\r\nbeta\r\n')
        asks(switchCommand('alpha'))
        asks(switchCommand('beta'))
      })

      test('blank lines, and lines of blanks, list nothing', () => {
        writeList('\n \n\t\nalpha\n')
        asks(switchCommand(' '))
        asks(switchCommand(''))
        passes(switchCommand('alpha'))
      })

      test('a name that is only a part of a listed line does not pass', () => {
        writeList('alpha beta\nalpha-beta\n')
        asks(switchCommand('alpha'))
        asks(switchCommand('beta'))
        passes(switchCommand('alpha-beta'))
      })

      test('a very long line does not make anything pass', () => {
        writeList(`alpha${'x'.repeat(60_000)}\nbeta\n`)  // a long line, in a file small enough to be read
        asks(switchCommand('alpha'))
        passes(switchCommand('beta'))
      })

      test('a file with a final line that has no newline is read', () => {
        writeList('alpha\nbeta')
        passes(switchCommand('beta'))
      })
    })

    describe('a projects.txt that is missing or cannot be used exempts nothing', () => {
      test('missing', () => {
        rmSync(listFile())
        asks(switchCommand('alpha'))
        asks(switchCommand('default'))
      })
      test('a directory', () => {
        rmSync(listFile())
        mkdirSync(listFile())
        asks(switchCommand('alpha'))
      })
      test('unreadable', () => {
        chmodSync(listFile(), 0)
        asks(switchCommand('alpha'))
        chmodSync(listFile(), 0o600)
      })
      test('a FIFO: no hang, no exemption', () => {
        rmSync(listFile())
        Bun.spawnSync(['mkfifo', listFile()])
        asks(switchCommand('alpha'))
      })
      test('over 64 KiB, even when the name is in it (a cut could make a different name)', () => {
        writeList(`alpha\n${'x\n'.repeat(40_000)}`)
        asks(switchCommand('alpha'))
      })
      test('a NUL byte anywhere', () => {
        writeList(Buffer.from('alpha\n\0\nbeta\n', 'latin1'))
        asks(switchCommand('alpha'))
        asks(switchCommand('beta'))
      })
      test('a symlink to a file elsewhere is a file like any other; to a directory it is not', () => {
        rmSync(listFile())
        mkdirSync(join(outer, 'a-directory'))
        symlinkSync(join(outer, 'a-directory'), listFile())
        asks(switchCommand('alpha'))
      })
    })

    test('the list is read at the time of the call', () => {
      passes(switchCommand('beta'))
      writeList('alpha\n')
      asks(switchCommand('beta'))
      passes(switchCommand('alpha'))
    })

    test('the list of another bot is not used', () => {
      mkdirSync(join(dir, 'run', 'test-force-other'), { recursive: true })
      writeFileSync(join(dir, 'run', 'test-force-other', 'projects.txt'), 'gamma\n')
      asks(switchCommand('gamma'))
      asks(switchCommand('gamma', dir, 'test-force-other'))
    })

    for (const [name, env] of [['unset', {}], ['invalid', { DISCORD_BOT_NAME: '../run/test-salesforce' }]] as const) {
      test(`nothing passes when DISCORD_BOT_NAME is ${name}`, () => {
        expect(outcome(switchCommand('alpha'), env as Record<string, string>).requests).toBe(1)
      })
    }

    test('sleep and new still pass, and the three do not leak into each other', () => {
      passes(`touch '${dir}/run/${BOTN}/sleep'`)
      passes(`touch '${dir}/run/${BOTN}/new'`)
      asks(`touch '${dir}/run/${BOTN}/switch'`)
      asks(`touch '${dir}/run/${BOTN}/projects.txt'`)
    })

    test('matches what bot-hook.sh prints, in a directory with an apostrophe and a keyword', () => {
      const odd = join(outer, "o'brien force")
      deployHook(odd)
      mkdirSync(join(odd, 'run', BOTN), { recursive: true })
      writeFileSync(join(odd, 'run', BOTN, 'projects.txt'), 'alpha\ndefault\n')
      const printed = runHook(['session-start', BOTN], startInput('compact'), { sentinelDir: odd }).stdout
      for (const name of ['alpha', 'default']) {
        const command = [...printed.matchAll(/run exactly: (touch .*)$/gm)].map(m => m[1]).find(c => c.endsWith(`/switch/${name}'`))!
        expect(command).toBeDefined()
        const r = runApprove(bash(command), asBot, { sentinelDir: odd })
        expect([name, r.code, r.calls]).toEqual([name, 0, []])
      }
    })

    test('a directory with many apostrophes still gets its commands through', () => {
      const odd = join(outer, "q'".repeat(120) + 'dir')
      deployHook(odd)
      mkdirSync(join(odd, 'run', BOTN), { recursive: true })
      writeFileSync(join(odd, 'run', BOTN, 'projects.txt'), 'alpha\n')
      const printed = runHook(['session-start', BOTN], startInput('compact'), { sentinelDir: odd }).stdout
      expect(printed).toContain('Projects: alpha')
    })
  })
})
