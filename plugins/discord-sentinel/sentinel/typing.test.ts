// Typing /goal and /compact at a session's prompt.
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandTyped, dialogOpen, goalText, GOAL_MAX, listScreenIds, literalForScreen, stuffChunks, typeCommand } from './sentinel.ts'
import { box, FOOTER, hardcopy, MARK, RULE, TOP } from './test-helpers.ts'

const empty = box('')
const goal = (text: string) => `/goal ${text}`

describe('v26 the goal as it is typed', () => {
  test('is one line of printable text', () => {
    expect(goalText('  ship\r\nit\t now\u001b[31m\u0015\u200b!  ')).toBe('ship it now[31m!')
    expect(goalText('a \u0007 b\u2028c\ud800d')).toBe('a b cd')
    expect(goalText('\u200b \u0001 \n')).toBe('')
    expect(goalText('an\u0303o cafe\u0301')).toBe('año café')
    expect(GOAL_MAX).toBe(400)
  })

  test('is stuffed in pieces screen takes, cut between characters', () => {
    const line = '/goal ' + '🎉é'.repeat(200) + ' '
    const parts = stuffChunks(line)
    expect(parts.join('')).toBe(line)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(500)
      expect(part.isWellFormed()).toBe(true)
    }
    expect(stuffChunks('\r')).toEqual(['\r'])
  })
})

describe('v26 the typed command on the screen', () => {
  const ok = (line: string, after: string, before = empty) => commandTyped(before, after, line)

  test('is the box, wrapped, with accents, an emoji, an @word and other characters', () => {
    for (const text of [
      'fix the tests',
      'revisa la configuración y añade el número, después avísame 🎉 ya',
      'é'.repeat(100) + ' ' + 'word '.repeat(60),
      'wait… then “merge” it — łódź 漢字 → done',
      'then tell @somebody',
      'x'.repeat(400),
    ]) expect(ok(goal(text), box(goal(text) + ' '))).toBe(true)
    expect(ok('/goal clear', box('/goal clear', ['✻ Working… (12s)', '  ctrl+y to paste deleted text'], [`${FOOTER} · esc to interrupt`]))).toBe(true)
  })

  test('is, under the menu typing /compact opens, and on a screen that keeps the raw bytes', () => {
    expect(ok('/compact', box('/compact', ['  ❯ /compact                        Free up context by summarizing the', '                                    conversation so far']))).toBe(true)
    const raw = `${RULE}\n${MARK}/goal año… ok\n${RULE}\n${FOOTER}\n`
    expect(ok('/goal año… ok', raw)).toBe(true)
  })

  test('is not, when the box holds anything else', () => {
    const line = goal('fix the tests')
    for (const after of [
      empty,
      box('half a sentence' + line),
      box(line + ' and more'),
      box(line.slice(0, -3)),
      box(line, ['⏺ work'], ['  one', '  two', '  three', FOOTER]),  // A menu under the box
      hardcopy(`${MARK}${line}\n${FOOTER}\n`),  // No rules around it
      hardcopy(`${TOP}\n${MARK}${line}\n${FOOTER}\n`),
      box(line).replace('o\ufffd/goal', '  /goal'),  // No mark
      box('y'.repeat(100), [`${MARK}${line}`, '⏺ done']),  // An older one in the conversation
      box(line, [], ['Which one?', '❯ 1. Red', '  2. Green', '  3. Blue', '  enter to select']),
    ]) expect(ok(line, after)).toBe(false)
  })

  test('is, when a character is written as a line break and splits its row', () => {
    // The low byte of "《" is that of a line feed; what follows is not indented.
    expect(ok(goal('a《b'), box(goal('a《b')))).toBe(true)
  })

  test('is not, when it was there before the typing', () => {
    const line = goal('fix the tests')
    expect(ok(line, box(line), box(line))).toBe(false)
  })

  test('the goal panel counts as a dialog', () => {
    expect(dialogOpen(' Goal\n fix the tests\n\n  esc to close\n')).toBe(true)
  })
})

describe('v26 typing a command', () => {
  const line = goal('fix the tests')
  /** A session whose captures are `screens` in turn, the last one for good. */
  const typing = async (screens: Array<string | null>, opts: { flags?: string; typed?: string } = {}) => {
    const sent: string[] = []
    const result = await typeCommand('7.claude-test-x', opts.typed ?? line, {
      list: () => `There is a screen on:\n\t7.claude-test-x\t(${opts.flags ?? 'Detached'})\n1 Socket in /x.\n`,
      capture: async () => screens.length > 1 ? screens.shift()! : screens[0]!,
      stuff: (_, text) => { sent.push(text) },
      settle: async () => {},
    })
    return { result, sent }
  }
  const U = '\u0015'

  test('presses Enter after seeing it, with a space typed behind it', async () => {
    expect(await typing([empty, box(line + ' ')])).toEqual({ result: 'sent', sent: [line + ' ', '\r'] })
  })

  // Behind a bare command Claude Code shows a grey hint in the box.
  const menu = ['  ❯ /compact                        Free up context by summarizing the', '                                    conversation so far']

  test('types /compact with nothing behind it, and Enter runs it from under its menu', async () => {
    expect(await typing([empty, box('/compact', menu)], { typed: '/compact' }))
      .toEqual({ result: 'sent', sent: ['/compact', '\r'] })
  })

  test('presses nothing when the box shows the hint of the space', async () => {
    const hinted = box('/compact  <optional custom summarization instructions>')
    expect(await typing([empty, hinted, empty], { typed: '/compact' }))
      .toEqual({ result: 'not-now', sent: ['/compact', U] })
  })

  test('clears until the box is seen empty', async () => {
    const two = goal('z'.repeat(120))
    expect(await typing([empty, box(two + 'q'), box(two.slice(0, 76)), empty], { typed: two }))
      .toEqual({ result: 'not-now', sent: [two + ' ', U, U] })
  })

  test('gives up clearing after 12, and also sends 12 when the box was never in sight', async () => {
    for (const screens of [[empty, box(line + ' more')], [empty, '⏺ scrolled\n  text\n'], [empty, null]]) {
      expect((await typing(screens)).sent).toEqual([line + ' ', ...Array(12).fill(U)])
    }
  })

  test('types nothing into a dialog or an attached screen, and presses nothing under one', async () => {
    const dialog = ' Do you want to proceed?\n ❯ 1. Yes\n  esc to cancel\n'
    expect(await typing([hardcopy(dialog)])).toEqual({ result: 'not-now', sent: [] })
    expect(await typing([empty], { flags: 'Attached' })).toEqual({ result: 'not-now', sent: [] })
    const under = box(line + ' ', [' Do you want to proceed?', ' Send or clear your message to answer'])
    expect(await typing([empty, under, empty])).toEqual({ result: 'not-now', sent: [line + ' ', U] })
  })

  test('clears a wrapped goal whole when a dialog seems to be up', async () => {
    const two = goal('z'.repeat(120))
    const under = box(two, ['⏺ press esc to cancel', ''])
    expect(await typing([empty, under, box(two.slice(0, 76)), empty], { typed: two }))
      .toEqual({ result: 'not-now', sent: [two + ' ', U, U] })
  })

  test('a goal that says the words of a dialog is still typed', async () => {
    const words = goal('make esc to cancel work')
    expect((await typing([empty, box(words + ' ')], { typed: words })).result).toBe('sent')
  })
})

// The owner's text goes through `screen -X stuff`, and most versions of screen read
// "^M" and "\015" in it as Enter, which would be pressed before the box is looked at.
describe('v26 a real screen', () => {
  test('is given what it would expand with a backslash, except by the version of macOS', () => {
    const text = 'a^Mb \\015 $HOME "q" # é'
    expect(literalForScreen(text, 'Screen version 4.00.03 (FAU) 23-Oct-06')).toBe(text)
    for (const version of ['Screen version 4.09.01 (GNU) 20-Aug-23', 'Screen version 5.0.1 (build on 2025-05-15)', '']) {
      expect(literalForScreen(text, version)).toBe('a\\^Mb \\\\015 \\$HOME "q" # é')
    }
  })

  test('types every character of a goal as it is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-stuff-'))
    const name = `test-stuff-${process.pid}`
    const got = join(dir, 'got')
    const line = goal('a^Mb ^C ^[ \\015 \\r \\\\ $HOME ${PATH} `id` "q" \'s\' 100% # ; é … ✅')
    try {
      execFileSync('screen', ['-dmS', name, 'bash', '-c', `stty raw -echo; echo up; exec cat > '${got}'`])
      const read = () => { try { return readFileSync(got, 'utf8') } catch { return undefined } }
      for (let i = 0; i < 100 && read() === undefined; i++) await Bun.sleep(50)
      const id = listScreenIds()!.find(id => id.endsWith(`.${name}`))!
      expect(await typeCommand(id, line)).toBe('not-now')  // No prompt box here
      const typed = `${line} `
      for (let i = 0; i < 100 && (read() ?? '').length < typed.length; i++) await Bun.sleep(50)
      // As JSON, or a failure does not show the control characters.
      expect(JSON.stringify(read()!.slice(0, typed.length))).toBe(JSON.stringify(typed))
      expect(read()!.slice(typed.length)).toMatch(/^\u0015*$/)  // Then only ^U, no Enter
    } finally {
      try { execFileSync('screen', ['-S', name, '-X', 'quit'], { stdio: 'ignore' }) } catch {}
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30000)
})
