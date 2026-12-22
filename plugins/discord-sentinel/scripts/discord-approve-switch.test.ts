// discord-approve.sh: the project switch command.
import { describe, test } from 'bun:test'
import { join } from 'node:path'
import { BOTN, switchCommand, passes, asks, useProjectList } from './discord-approve-test-helpers.ts'
import { outer, dir, useSentinelDir } from './test-helpers.ts'

useSentinelDir()

describe('discord-approve.sh', () => {
  // run/<bot>/projects.txt is written by the daemon, but its content is not trusted:
  // a name is exempt only when it is a clean line of that file AND a valid name.
  describe('the switch command is exempt only for a project the bot lists', () => {
    useProjectList()

    for (const name of ['alpha', 'beta', 'default']) {
      test(`passes for the listed project ${name}, exactly or with space, tab and newline around it`, () => {
        passes(switchCommand(name))
        passes(`  \t${switchCommand(name)} \n\n`)
      })
    }

    test('does not pass for a name that is not listed', () => {
      asks(switchCommand('gamma'))
    })

    for (const [name, wrap] of [
      ['a prefix of a listed name', () => switchCommand('alph')],
      ['a listed name with something after it', () => switchCommand('alphabet')],
      ['an upper case spelling', () => switchCommand('Alpha')],
      ['a second path part', () => switchCommand('alpha/x')],
      ['a path that leads back', () => switchCommand('alpha/../beta')],
      ['a double slash', () => `touch '${dir}/run/${BOTN}/switch//alpha'`],
      ['a dot part', () => `touch '${dir}/run/${BOTN}/switch/./alpha'`],
      ['a trailing slash', () => switchCommand('alpha/')],
      ['no name', () => switchCommand('')],
      ['a name followed by a second file', () => `${switchCommand('alpha')} '${dir}/x'`],
      ['a name followed by a command', () => `${switchCommand('alpha')}; true`],
      ['a command before it', () => `true; ${switchCommand('alpha')}`],
      ['two requests in one command', () => `${switchCommand('alpha')} ${switchCommand('beta').slice(6)}`],
      ['rm', () => switchCommand('alpha').replace('touch', 'rm')],
      ['the file made through tee', () => `tee '${dir}/run/${BOTN}/switch/alpha'`],
      ['another bot', () => switchCommand('alpha', dir, 'test-force-other')],
      ['another install', () => switchCommand('alpha', join(outer, 'elsewhere'))],
      ['a carriage return after it', () => `${switchCommand('alpha')}\r`],
      ['a form feed before it', () => `\f${switchCommand('alpha')}`],
      ['the quote left open', () => `touch '${dir}/run/${BOTN}/switch/alpha`],
      ['a glob', () => switchCommand('*')],
      ['braces', () => switchCommand('{alpha,beta}')],
      ['a substitution', () => switchCommand('$(id)')],
    ] as const) {
      test(`does not pass for ${name}`, () => {
        asks(wrap())
      })
    }
  })
})
