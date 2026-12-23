// doctor.sh --status.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SESSION_ID, outer, useSentinelDir } from './test-helpers.ts'
import {
  TOKEN,
  SHAPED,
  home,
  project,
  put,
  inTarget,
  sibling,
  writeBots,
  oneBot,
  REMEMBER,
  installedIds,
  doctor,
  useDoctorInstall,
} from './doctor-test-helpers.ts'

useSentinelDir()

describe('doctor.sh', () => {
  useDoctorInstall()

  describe('--status', () => {
    const iso = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString()
    const session = { pid: 456, started_at: '2026-12-01T00:00:00.000Z', session_id: SESSION_ID, ready: true }
    const daemonStatus = (secondsAgo: number) => put(inTarget('status.json'), JSON.stringify({
      version: '2.0.0', pid: 123, started_at: iso(3600), updated_at: iso(secondsAgo),
      bots: { 'test-one': { label: 'stale label', status: 'active', session } },
    }))
    const status = (env: Record<string, string> = {}) => {
      const r = doctor(['--status'], { env })
      expect(r.code).toBe(0)
      return JSON.parse(r.stdout)
    }
    const settings = {
      label: 'One', project: null, model: null, effort: null, permission_mode: null, approval_channel: null,
      idle_timeout_minutes: null, timeout_hours: null, auto_recover_rate_limit: null,
      plugins: null, new_conversation_after_hours: null, conversation: 'none', projects: null, current_project: 'default',
    }
    const pinFile = (body: unknown) => put(inTarget('run/test-one/session.json'), JSON.stringify(body))

    test('a fresh status.json supplies the runtime fields', () => {
      daemonStatus(5)
      writeBots({ 'test-one': { token: TOKEN, label: 'One', auto_recover_rate_limit: false, timeout_hours: 0, extra: TOKEN } },
        { owner_id: '123456789', default_project: project })
      const out = status()
      expect(out).toEqual({
        source: 'daemon',
        service: 'unknown',
        daemon: { version: '2.0.0', pid: 123, started_at: expect.any(String), updated_at: expect.any(String) },
        config: { owner_id: '123456789', default_project: project },
        installed_plugins: ['discord-sentinel@discord-sentinel', REMEMBER],
        bots: {
          'test-one': {
            ...settings, auto_recover_rate_limit: false, timeout_hours: 0,
            personality: true, status: 'active', session,
          },
        },
      })
    })

    // The fallback says what the next message does, as far as the files tell.
    describe('the conversation, when only the files are known', () => {
      const states = (out: any) => out.bots['test-one']
      const transcript = () => join(outer, 'transcript.jsonl')

      test('a session id that ends in a newline is not a pin', () => {
        oneBot()
        writeFileSync(transcript(), '')
        pinFile({ session_id: `${SESSION_ID}\n`, transcript_path: transcript() })
        expect(states(status()).conversation).toBe('new-on-next-message')
      })

      test('a session id with something in front of it is not a pin either', () => {
        oneBot()
        writeFileSync(transcript(), '')
        pinFile({ session_id: `x\n${SESSION_ID}`, transcript_path: transcript() })
        expect(states(status()).conversation).toBe('new-on-next-message')
      })

      test('a valid pin whose transcript is gone starts a new conversation, as the pin check says', () => {
        oneBot()
        pinFile({ session_id: SESSION_ID, transcript_path: join(outer, 'no-such-transcript.jsonl') })
        expect(doctor().find('WARN', 'pin')[0]).toContain('fresh conversation')
        expect(states(status()).conversation).toBe('new-on-next-message')
      })

      test('a valid pin with its transcript is resumed', () => {
        oneBot()
        writeFileSync(transcript(), '')
        pinFile({ session_id: SESSION_ID, transcript_path: transcript() })
        expect(states(status()).conversation).toBe('pinned')
      })

      test('a pin file that is a directory is a file that cannot be resumed', () => {
        oneBot()
        mkdirSync(inTarget('run/test-one/session.json'), { recursive: true })
        expect(states(status()).conversation).toBe('new-on-next-message')
      })
    })

    describe('projects and the current project', () => {
      const states = (out: any) => out.bots['test-one']
      const current = (text: string | null) => {
        mkdirSync(inTarget('run/test-one'), { recursive: true })
        if (text !== null) writeFileSync(inTarget('run/test-one/project'), text)
      }

      for (const source of ['fallback', 'daemon'] as const) {
        describe(`from ${source}`, () => {
          const arrange = () => { if (source === 'daemon') daemonStatus(5) }

          for (const [name, value, expected] of [
            ['absent', undefined, null], ['null', null, null], ['empty', {}, null], ['only invalid entries', { Bad: '/a', default: '/d', rel: 'x', num: 5 }, null], ['a string', '/a', null], ['a list', ['/a'], null], ['a number', 3, null],
            ['valid entries', { alpha: '/a', beta: '/b/c' }, { alpha: '/a', beta: '/b/c' }],
          ] as const) {
            test(`projects ${name}`, () => {
              arrange()
              oneBot(value === undefined ? {} : { projects: value })
              expect(states(status()).projects).toEqual(expected)
            })
          }

          test('entries that would be ignored are left out', () => {
            arrange()
            oneBot({
              projects: {
                alpha: '/a', Bad: '/b', 'a b': '/c', default: '/d', rel: 'x/y', dot: '.', num: 5, nil: null, list: ['/a'],
                ['x'.repeat(33)]: '/e', ['y'.repeat(32)]: '/f', 'tilde': '~/x', empty: '',
              },
            })
            expect(states(status()).projects).toEqual({ alpha: '/a', ['y'.repeat(32)]: '/f' })
          })

          test('a token pasted into a name or a folder is not printed', () => {
            arrange()
            oneBot({ projects: { alpha: TOKEN, [SHAPED]: '/x' } })
            expect(JSON.stringify(states(status()).projects)).not.toContain(TOKEN)
          })

          test('an entry that has a newline in its name does not get in', () => {
            arrange()
            oneBot({ projects: { 'alpha\n': '/a', beta: '/b' } })
            expect(states(status()).projects).toEqual({ beta: '/b' })
          })

          for (const [name, text, expected] of [
            ['absent', null, 'default'], ['empty', '', 'default'], ['default', 'default\n', 'default'],
            ['a configured project', 'alpha\n', 'alpha'], ['no final newline', 'alpha', 'alpha'],
            ['not configured', 'gamma\n', 'default'], ['an invalid name', 'Alpha\n', 'default'], ['a path', '../x\n', 'default'],
            ['with trailing blanks', 'alpha \t\n', 'alpha'], ['a second line', 'alpha\nbeta\n', 'alpha'],
          ] as const) {
            test(`current_project is ${expected} when run/<bot>/project is ${name}`, () => {
              arrange()
              oneBot({ projects: { alpha: '/a', beta: '/b' } })
              current(text)
              expect(states(status()).current_project).toBe(expected)
            })
          }

          test('a project that is no longer configured is default', () => {
            arrange()
            oneBot({ projects: { beta: '/b' } })
            current('alpha\n')
            expect(states(status()).current_project).toBe('default')
          })

          test('without any projects the current one is default whatever the file says', () => {
            arrange()
            oneBot()
            current('alpha\n')
            expect(states(status()).current_project).toBe('default')
          })

          test('a current-project file that is a directory or enormous is default', () => {
            arrange()
            oneBot({ projects: { alpha: '/a' } })
            mkdirSync(inTarget('run/test-one/project'), { recursive: true })
            expect(states(status()).current_project).toBe('default')
            rmSync(inTarget('run/test-one/project'), { recursive: true })
            current('alpha'.padEnd(300_000, 'x'))
            expect(states(status()).current_project).toBe('default')
          })
        })
      }

      describe('what the daemon says', () => {
        const daemonSays = (value: unknown) => put(inTarget('status.json'), JSON.stringify({
          version: '2.1.0', pid: 1, started_at: iso(10), updated_at: iso(5),
          bots: { 'test-one': { status: 'idle', session: null, current_project: value } },
        }))

        test('its current project wins over the file', () => {
          oneBot({ projects: { alpha: '/a', beta: '/b' } })
          current('alpha\n')
          daemonSays('beta')
          expect(states(status()).current_project).toBe('beta')
        })

        for (const [name, value] of [['absent', undefined], ['a number', 3], ['null', null], ['an invalid name', 'Not Valid'], ['a path', '/a']] as const) {
          test(`${name} falls back to the file`, () => {
            oneBot({ projects: { alpha: '/a' } })
            current('alpha\n')
            daemonSays(value)
            expect(states(status()).current_project).toBe('alpha')
          })
        }

        test('the projects themselves still come from bots.json', () => {
          oneBot({ projects: { alpha: '/a' } })
          put(inTarget('status.json'), JSON.stringify({
            version: '2.1.0', pid: 1, started_at: iso(10), updated_at: iso(5),
            bots: { 'test-one': { status: 'idle', session: null, projects: { other: '/o' } } },
          }))
          expect(states(status()).projects).toEqual({ alpha: '/a' })
        })
      })
    })

    describe('plugins, conversation and installed plugins', () => {
      const states = (out: any) => out.bots['test-one']

      test('the installed ids are sorted, and empty without the file', () => {
        installedIds('zeta@m', 'alpha@m', 'discord@claude-plugins-official')
        expect(status().installed_plugins).toEqual([
          'alpha@m', 'discord-sentinel@discord-sentinel', 'discord@claude-plugins-official', 'zeta@m',
        ])
        rmSync(join(home, '.claude', 'plugins', 'installed_plugins.json'))
        expect(status().installed_plugins).toEqual([])
      })

      for (const [name, content] of [['broken', '{'], ['a list', '[]'], ['no plugins key', '{}'], ['plugins as a list', '{"plugins":["a"]}']]) {
        test(`${name} installed_plugins.json gives an empty list`, () => {
          put(join(home, '.claude', 'plugins', 'installed_plugins.json'), content)
          expect(status().installed_plugins).toEqual([])
        })
      }

      for (const source of ['fallback', 'daemon'] as const) {
        describe(`from ${source}`, () => {
          const arrange = () => { if (source === 'daemon') daemonStatus(5) }

          test('plugins and the hours are carried as written', () => {
            arrange()
            oneBot({ plugins: ['tools', 'remember@m'], new_conversation_after_hours: 8 })
            expect(states(status())).toMatchObject({ plugins: ['tools', 'remember@m'], new_conversation_after_hours: 8 })
            expect(status().source).toBe(source)
          })

          test('an empty list stays an empty list', () => {
            arrange()
            oneBot({ plugins: [] })
            expect(states(status()).plugins).toEqual([])
          })

          for (const [name, extra] of [
            ['unset', {}],
            ['a string for plugins', { plugins: 'tools' }],
            ['a list holding a number', { plugins: ['tools', 3] }],
            ['an object for plugins', { plugins: {} }],
            ['text for the hours', { new_conversation_after_hours: '8' }],
            ['zero hours', { new_conversation_after_hours: 0 }],
            ['negative hours', { new_conversation_after_hours: -2 }],
            ['null', { plugins: null, new_conversation_after_hours: null }],
          ] as const) {
            test(`${name} is reported as null`, () => {
              arrange()
              oneBot(extra)
              expect(states(status())).toMatchObject({ plugins: null, new_conversation_after_hours: null })
            })
          }

          test('fractions of an hour are kept', () => {
            arrange()
            oneBot({ new_conversation_after_hours: 0.5 })
            expect(states(status()).new_conversation_after_hours).toBe(0.5)
          })

          test('no pin means no conversation', () => {
            arrange()
            expect(states(status()).conversation).toBe('none')
          })

          test('a pin with its transcript means a pinned conversation', () => {
            arrange()
            put(join(outer, 'transcript-1.jsonl'), '')
            pinFile({ session_id: SESSION_ID, transcript_path: join(outer, 'transcript-1.jsonl'), cwd: project })
            expect(states(status()).conversation).toBe('pinned')
          })

          test('a pin whose transcript is gone means a new conversation on the next message', () => {
            arrange()
            pinFile({ session_id: SESSION_ID, transcript_path: join(outer, 'gone.jsonl'), cwd: '/p' })
            expect(states(status()).conversation).toBe('new-on-next-message')
          })

          test('a reset marker means a new conversation on the next message', () => {
            arrange()
            pinFile({ reset: true, at: '2026-12-02T00:00:00Z' })
            expect(states(status()).conversation).toBe('new-on-next-message')
          })

          for (const [name, body] of [
            ['a pin without a transcript path', { session_id: SESSION_ID }],
            ['a pin with an id that is not a UUID', { session_id: 'x', transcript_path: '/t.jsonl' }],
            ['an empty object', {}],
            ['a reset that is not true', { reset: 'true' }],
            ['an array', []],
          ] as const) {
            test(`${name} is a pin file that will not be resumed`, () => {
              arrange()
              pinFile(body)
              expect(states(status()).conversation).toBe('new-on-next-message')
            })
          }

          test('a broken pin file is a pin file that will not be resumed', () => {
            arrange()
            put(inTarget('run/test-one/session.json'), '{')
            expect(states(status()).conversation).toBe('new-on-next-message')
          })
        })
      }

      describe('what the daemon says about the conversation', () => {
        const daemonSays = (conversation: unknown) => put(inTarget('status.json'), JSON.stringify({
          version: '2.1.0', pid: 123, started_at: iso(3600), updated_at: iso(5),
          bots: { 'test-one': { status: 'idle', session: null, conversation } },
        }))

        for (const value of ['pinned', 'new-on-next-message', 'none']) {
          test(`${value} is taken over from status.json`, () => {
            pinFile(value === 'none' ? { session_id: SESSION_ID, transcript_path: '/t' } : { reset: true })
            daemonSays(value)
            const out = status()
            expect(out.source).toBe('daemon')
            expect(states(out).conversation).toBe(value)
          })
        }

        for (const [name, value] of [['absent', undefined], ['unknown', 'maybe'], ['a number', 3], ['null', null]] as const) {
          test(`a value that is ${name} falls back to the files`, () => {
            pinFile({ reset: true })
            daemonSays(value)
            expect(states(status()).conversation).toBe('new-on-next-message')
          })
        }

        test('settings still come from bots.json, not from the daemon', () => {
          oneBot({ plugins: ['a'], new_conversation_after_hours: 3 })
          put(inTarget('status.json'), JSON.stringify({
            version: '2.1.0', pid: 1, started_at: iso(10), updated_at: iso(5),
            bots: { 'test-one': { status: 'idle', session: null, plugins: ['other'], new_conversation_after_hours: 99 } },
          }))
          expect(states(status())).toMatchObject({ plugins: ['a'], new_conversation_after_hours: 3 })
        })
      })

      test('a token pasted into plugins is not printed', () => {
        oneBot({ plugins: [TOKEN, SHAPED] })
        const r = doctor(['--status'])
        expect(JSON.parse(r.stdout).bots['test-one'].plugins).toEqual(['[redacted]', '[redacted]'])
      })

      test('the conversation of a bot with an invalid name is none', () => {
        writeBots({ '../x': { token: TOKEN } })
        expect(status().bots['../x']).toMatchObject({ conversation: 'none', plugins: null })
      })
    })

    describe('the fallback follows the launch rule as far as the files allow', () => {
      const alpha = () => { const p = sibling('projects/alpha'); mkdirSync(p, { recursive: true }); return p }
      const transcript = () => { put(inTarget('t.jsonl'), '{}\n'); return inTarget('t.jsonl') }
      const conversation = (pin: Record<string, unknown>) => {
        oneBot({ projects: { alpha: alpha() } })
        put(inTarget('run/test-one/project'), 'alpha\n')
        pinFile({ session_id: SESSION_ID, transcript_path: transcript(), ...pin })
        return status().bots['test-one'].conversation
      }

      test('a pin made in another folder is not "pinned" in a named project', () => {
        expect(conversation({ cwd: project })).toBe('new-on-next-message')
      })

      test('a pin that does not say where it ran is not "pinned" in a named project', () => {
        expect(conversation({})).toBe('new-on-next-message')
      })

      test('a pin made in the project folder is "pinned"', () => {
        expect(conversation({ cwd: alpha() })).toBe('pinned')
      })

      describe('which folder the pin has to come from', () => {
        const folderAt = (name: string) => { const p = sibling(`folders/${name}`); mkdirSync(p, { recursive: true }); return p }
        const withPin = (extra: Record<string, unknown>, pin: Record<string, unknown>, current?: string) => {
          oneBot(extra)
          if (current !== undefined) put(inTarget('run/test-one/project'), `${current}\n`)
          pinFile({ session_id: SESSION_ID, transcript_path: transcript(), ...pin })
          return status().bots['test-one'].conversation
        }

        test('the default project: the pin of its own folder is pinned', () => {
          expect(withPin({}, { cwd: project })).toBe('pinned')
        })
        test('the default project: the folder is compared as a directory, not as text', () => {
          const link = sibling('link-to-project')
          symlinkSync(project, link)
          expect(withPin({}, { cwd: link })).toBe('pinned')
          expect(withPin({}, { cwd: `${project}/` })).toBe('pinned')
          expect(withPin({}, { cwd: `${project}/../app` })).toBe('pinned')
        })
        test('the default project: a pin made in another folder is not resumed', () => {
          expect(withPin({}, { cwd: folderAt('elsewhere') })).toBe('new-on-next-message')
        })
        test('the default project: a pin from before 2.1, with no folder, is resumed', () => {
          expect(withPin({}, {})).toBe('pinned')
        })
        for (const [name, cwd] of [['a folder that does not exist', '/no/such/folder'], ['a relative path', 'projects/app'], ['an empty path', ''], ['a number', 5]] as const) {
          test(`the default project: ${name} as the pin's folder is a different folder`, () => {
            const expected = cwd === '' || typeof cwd === 'number' ? 'pinned' : 'new-on-next-message'  // no usable cwd = a 2.0 pin
            expect(withPin({}, { cwd })).toBe(expected)
          })
        }
        test('the default project: a folder that is missing is made again at launch, so the same path is the same folder', () => {
          expect(withPin({ project: sibling('not-there') }, { cwd: sibling('not-there') })).toBe('pinned')
        })
        test('without "project" the folder is _config.default_project', () => {
          const main = folderAt('main')
          writeBots({ 'test-one': { token: TOKEN, label: 'One' } }, { owner_id: '123456789', default_project: main })
          pinFile({ session_id: SESSION_ID, transcript_path: transcript(), cwd: main })
          expect(status().bots['test-one'].conversation).toBe('pinned')
          pinFile({ session_id: SESSION_ID, transcript_path: transcript(), cwd: project })
          expect(status().bots['test-one'].conversation).toBe('new-on-next-message')
        })
        test('without either it is ~/Documents', () => {
          mkdirSync(join(home, 'Documents'), { recursive: true })
          writeBots({ 'test-one': { token: TOKEN, label: 'One' } })
          pinFile({ session_id: SESSION_ID, transcript_path: transcript(), cwd: join(home, 'Documents') })
          expect(status().bots['test-one'].conversation).toBe('pinned')
        })
        test('a named project: the pin of its folder, even through a link, is pinned', () => {
          const a = folderAt('alpha')
          const link = sibling('link-to-alpha')
          symlinkSync(a, link)
          expect(withPin({ projects: { alpha: a } }, { cwd: link }, 'alpha')).toBe('pinned')
        })
        test('a named project: the default folder is another folder', () => {
          expect(withPin({ projects: { alpha: folderAt('alpha') } }, { cwd: project }, 'alpha')).toBe('new-on-next-message')
        })
        test('a named project: another project\'s folder is another folder', () => {
          expect(withPin({ projects: { alpha: folderAt('alpha'), beta: folderAt('beta') } }, { cwd: folderAt('beta') }, 'alpha')).toBe('new-on-next-message')
        })
        test('a named project: a pin with no folder is not resumed', () => {
          expect(withPin({ projects: { alpha: folderAt('alpha') } }, {}, 'alpha')).toBe('new-on-next-message')
        })
        test('a named project whose folder is missing: nothing is resumed', () => {
          const gone = sibling('folders/gone')
          expect(withPin({ projects: { alpha: gone } }, { cwd: gone }, 'alpha')).toBe('new-on-next-message')
        })
        test('a current project that is not configured is the default project: its parked pin is what is judged', () => {
          oneBot({ projects: { beta: folderAt('beta') } })
          put(inTarget('run/test-one/project'), 'alpha\n')
          put(inTarget('run/test-one/pins/default.json'), JSON.stringify({ session_id: SESSION_ID, transcript_path: inTarget('t.jsonl'), cwd: project }))
          put(inTarget('t.jsonl'), '{}\n')
          expect(status().bots['test-one'].conversation).toBe('pinned')
          put(inTarget('run/test-one/pins/default.json'), JSON.stringify({ session_id: SESSION_ID, transcript_path: inTarget('t.jsonl'), cwd: folderAt('alpha') }))
          expect(status().bots['test-one'].conversation).toBe('new-on-next-message')
        })
        test('a reset marker and a missing transcript still win', () => {
          oneBot({})
          pinFile({ reset: true })
          expect(status().bots['test-one'].conversation).toBe('new-on-next-message')
          pinFile({ session_id: SESSION_ID, transcript_path: sibling('gone.jsonl'), cwd: project })
          expect(status().bots['test-one'].conversation).toBe('new-on-next-message')
        })
        test('the daemon\'s own value still wins when it is running', () => {
          daemonStatus(5)
          put(inTarget('status.json'), JSON.stringify({
            version: '2.1.0', pid: 1, started_at: iso(10), updated_at: iso(5),
            bots: { 'test-one': { status: 'idle', session: null, conversation: 'pinned' } },
          }))
          oneBot({})
          pinFile({ session_id: SESSION_ID, transcript_path: transcript(), cwd: folderAt('elsewhere') })
          expect(status().bots['test-one'].conversation).toBe('pinned')
        })
      })

      for (const [name, projects] of [['an empty object', {}], ['only invalid entries', { Bad: '/x', rel: 'x/y' }]] as const) {
        test(`projects is null for ${name}, as the daemon reports it`, () => {
          oneBot({ projects })
          expect(status().bots['test-one'].projects).toBeNull()
        })
      }

      test('a token pasted as a project folder is not printed by the projects check', () => {
        oneBot({ projects: { alpha: TOKEN, beta: SHAPED } })
        doctor()  // the helper fails the test if the output holds either secret
      })

      test('a token pasted as a project name is not printed by the projects check', () => {
        oneBot({ projects: { [TOKEN]: '/x', [SHAPED]: '/y' } })
        doctor()
      })
    })

    test('a very large finite number of hours is still a limit', () => {
      put(inTarget('bots.json'), `{"_config":{"owner_id":"123456789"},"test-one":{"token":"${TOKEN}","label":"One","project":"${project}","new_conversation_after_hours":1e300}}`)
      const r = doctor()
      expect(r.lines.filter(l => l.includes(' conversation — ') && l.startsWith('WARN'))).toEqual([])
      expect(status().bots['test-one'].new_conversation_after_hours).toBe(1e300)
    })

    test('a number too large for a double is no limit in --status either', () => {
      put(inTarget('bots.json'), `{"_config":{"owner_id":"123456789"},"test-one":{"token":"${TOKEN}","label":"One","project":"${project}","new_conversation_after_hours":1e999}}`)
      expect(status().bots['test-one'].new_conversation_after_hours).toBeNull()
    })

    test('1e999 hours is invalid, as the daemon reads it, and the doctor says it is ignored', () => {
      put(inTarget('bots.json'), `{"_config":{"owner_id":"123456789"},"test-one":{"token":"${TOKEN}","label":"One","new_conversation_after_hours":1e999}}`)
      const r = doctor()
      expect(r.lines.filter(l => l.includes(' conversation — ') && l.startsWith('WARN'))).toHaveLength(1)
    })

    describe('the fallback judges the conversation as the daemon does', () => {
      const folder = (name: string) => { const p = sibling(`projects/${name}`); mkdirSync(p, { recursive: true }); return p }
      const transcript = () => { put(inTarget('t.jsonl'), '{}\n'); return inTarget('t.jsonl') }
      const pin = (cwd?: string) => ({ session_id: SESSION_ID, transcript_path: transcript(), ...(cwd === undefined ? {} : { cwd }) })
      const conversation = () => status().bots['test-one'].conversation
      // alpha was the current project and is no longer configured; the next launch moves the bot
      // back to default and resumes default's own, parked, conversation (or none if nothing is parked).
      const removed = (parked: unknown | null, current: unknown) => {
        oneBot({ project, projects: { beta: folder('beta') } })
        put(inTarget('run/test-one/project'), 'alpha\n')
        put(inTarget('run/test-one/session.json'), JSON.stringify(current))
        if (parked !== null) put(inTarget('run/test-one/pins/default.json'), JSON.stringify(parked))
      }

      test('a project that is no longer configured: the parked conversation of default is what the next launch resumes', () => {
        removed(pin(project), pin(folder('alpha')))
        expect(conversation()).toBe('pinned')
      })

      test('a project that is no longer configured, with a reset marker in place: still default\'s parked conversation', () => {
        removed(pin(project), { reset: true, at: '2026-12-02T00:00:00.000Z' })
        expect(conversation()).toBe('pinned')
      })

      test('a project that is no longer configured and nothing parked: the next launch has no pin file', () => {
        removed(null, pin(folder('alpha')))
        expect(conversation()).toBe('none')
      })

      test('a pin made in the default folder is pinned although the folder is gone (the launch makes it again)', () => {
        const gone = sibling('projects/gone-default')
        oneBot({ project: gone })
        put(inTarget('run/test-one/session.json'), JSON.stringify(pin(gone)))
        expect(conversation()).toBe('pinned')
      })

      // A FIFO opened for reading waits for a writer. Whatever is stuck on it is let go
      // by opening it for both reading and writing once, so no process outlives the test.
      const release = (path: string) => Bun.spawnSync(['bash', '-c', 'exec 3<>"$1"', 'x', path], { timeout: 5000 })

      test('a session.json that is a FIFO does not make --status hang, and is a file that will not be resumed', () => {
        oneBot({ project })
        mkdirSync(inTarget('run/test-one'), { recursive: true })
        const fifo = inTarget('run/test-one/session.json')
        Bun.spawnSync(['mkfifo', fifo])
        try {
          const r = doctor(['--status'])  // the helper gives up after 15 s: a hang shows as no exit code
          expect(r.code).toBe(0)
          expect(JSON.parse(r.stdout).bots['test-one'].conversation).toBe('new-on-next-message')
        } finally {
          release(fifo)
        }
      }, 30000)

      test('the checks do not hang on a session.json that is a FIFO either', () => {
        oneBot({ project })
        mkdirSync(inTarget('run/test-one'), { recursive: true })
        const fifo = inTarget('run/test-one/session.json')
        Bun.spawnSync(['mkfifo', fifo])
        try {
          const r = doctor()
          expect(r.code).toBe(0)
          expect(r.find('WARN', 'pin')).toEqual([expect.stringContaining('not an ordinary file')])
        } finally {
          release(fifo)
        }
      }, 30000)

      test('a lock file that is a FIFO does not make --status hang', () => {
        oneBot({ project })
        mkdirSync(inTarget('locks'), { recursive: true })
        const fifo = inTarget('locks/test-one.lock')
        Bun.spawnSync(['mkfifo', fifo])
        try {
          expect(doctor(['--status']).code).toBe(0)
        } finally {
          release(fifo)
        }
      }, 30000)

      test('a parked pin that is a FIFO does not hang either, and is a pin file that will not be resumed', () => {
        removed(null, pin(folder('alpha')))
        mkdirSync(inTarget('run/test-one/pins'), { recursive: true })
        const fifo = inTarget('run/test-one/pins/default.json')
        Bun.spawnSync(['mkfifo', fifo])
        try {
          const r = doctor(['--status'])
          expect(r.code).toBe(0)
          expect(JSON.parse(r.stdout).bots['test-one'].conversation).toBe('new-on-next-message')
        } finally {
          release(fifo)
        }
      }, 30000)

      describe('a current project that is no longer configured: what the next launch resumes is default\'s parked pin', () => {
        test('a parked pin of another folder is not resumed', () => {
          removed(pin(folder('elsewhere')), pin(folder('alpha')))
          expect(conversation()).toBe('new-on-next-message')
        })
        test('a parked pin with no folder (2.0) is resumed in the default project', () => {
          removed(pin(), pin(folder('alpha')))
          expect(conversation()).toBe('pinned')
        })
        test('a parked reset marker, an unusable file and a missing transcript are pins that will not be resumed', () => {
          removed({ reset: true }, pin(folder('alpha')))
          expect(conversation()).toBe('new-on-next-message')
          put(inTarget('run/test-one/pins/default.json'), '{')
          expect(conversation()).toBe('new-on-next-message')
          put(inTarget('run/test-one/pins/default.json'), JSON.stringify({ ...pin(project), transcript_path: sibling('gone.jsonl') }))
          expect(conversation()).toBe('new-on-next-message')
        })
        test('a parked pin that is a directory is a pin file that will not be resumed', () => {
          removed(null, pin(folder('alpha')))
          mkdirSync(inTarget('run/test-one/pins/default.json'), { recursive: true })
          expect(conversation()).toBe('new-on-next-message')
        })
        test('session.json is not consulted at all', () => {
          removed(pin(project), pin(project))
          rmSync(inTarget('run/test-one/session.json'))
          expect(conversation()).toBe('pinned')
        })
        test('a current project that is still configured is judged by session.json, not by the parked default', () => {
          oneBot({ project, projects: { alpha: folder('alpha') } })
          put(inTarget('run/test-one/project'), 'alpha\n')
          put(inTarget('run/test-one/pins/default.json'), JSON.stringify(pin(project)))
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(folder('beta'))))
          expect(conversation()).toBe('new-on-next-message')
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(folder('alpha'))))
          expect(conversation()).toBe('pinned')
        })
        test('the project name "default" and a missing project file are the default project too', () => {
          oneBot({ project })
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(project)))
          put(inTarget('run/test-one/pins/default.json'), JSON.stringify(pin(folder('elsewhere'))))
          expect(conversation()).toBe('pinned')
          put(inTarget('run/test-one/project'), 'default\n')
          expect(conversation()).toBe('pinned')
        })
      })

      describe('the default folder is made again at launch, so a missing one still counts', () => {
        test('the same path written with a trailing slash', () => {
          const gone = sibling('projects/gone-default')
          oneBot({ project: gone })
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(`${gone}/`)))
          expect(conversation()).toBe('pinned')
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(`${gone}//`)))
          expect(conversation()).toBe('pinned')
        })
        test('another path is another folder', () => {
          const gone = sibling('projects/gone-default')
          oneBot({ project: gone })
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(sibling('projects/gone-other'))))
          expect(conversation()).toBe('new-on-next-message')
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(`${gone}x`)))
          expect(conversation()).toBe('new-on-next-message')
        })
        test('a folder that exists is compared as a directory, a missing one as text', () => {
          oneBot({ project: sibling('projects/not-yet') })
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(project)))  // an existing directory against a missing one
          expect(conversation()).toBe('new-on-next-message')
        })
        test('a named project with a missing folder is never launched, so nothing is resumed', () => {
          const gone = sibling('projects/gone-named')
          oneBot({ projects: { alpha: gone } })
          put(inTarget('run/test-one/project'), 'alpha\n')
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(gone)))
          expect(conversation()).toBe('new-on-next-message')
          put(inTarget('run/test-one/session.json'), JSON.stringify(pin(`${gone}/`)))
          expect(conversation()).toBe('new-on-next-message')
        })
      })
    })

    test('a bot the daemon does not list yet comes from its lock', () => {
      daemonStatus(5)
      writeBots({ 'test-one': { token: TOKEN }, 'test-two': { token: TOKEN } })
      const out = status()
      expect(out.bots['test-two']).toMatchObject({ status: 'offline', session: null, personality: false })
    })

    for (const [name, arrange] of [
      ['stale', () => daemonStatus(600)],
      ['missing', () => {}],
      ['broken', () => put(inTarget('status.json'), '{')],
    ] as const) {
      test(`a ${name} status.json falls back to locks`, () => {
        arrange()
        writeBots({ 'test-one': { token: TOKEN, label: 'One' }, 'test-two': { token: TOKEN } })
        put(inTarget('locks/test-one.lock'), `${process.pid}\n`)
        put(inTarget('locks/test-two.lock'), '2147483000\n')
        const out = status()
        expect(out.source).toBe('fallback')
        expect(out.daemon).toBeNull()
        expect(out.bots['test-one']).toEqual({
          ...settings, personality: true, status: 'active',
          session: { pid: process.pid, started_at: null, session_id: null, ready: null },
        })
        expect(out.bots['test-two']).toMatchObject({ status: 'offline', session: null })
      })
    }

    test('without bots.json there is no config and no bots', () => {
      rmSync(inTarget('bots.json'))
      expect(status()).toMatchObject({ source: 'fallback', config: null, bots: {} })
    })

    test('with nothing installed it still answers', () => {
      const out = status({ SENTINEL_DIR: sibling('nothing-here') })
      expect(out).toEqual({
        source: 'fallback', service: 'unknown', daemon: null, config: null, bots: {},
        installed_plugins: ['discord-sentinel@discord-sentinel', REMEMBER],
      })
    })

    test('a broken bots.json is reported without its content', () => {
      put(inTarget('bots.json'), `{"test-one":{"token":"${TOKEN}",`)
      const r = doctor(['--status'])
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout)).toMatchObject({ config: null, bots: {} })
      expect(r.stderr).toContain('not valid')
    })

    for (const [name, owner] of [
      ['a number', 123456789012345678], ['false', false], ['an array', ['1']], ['an object', { id: '1' }],
    ] as const) {
      test(`an owner_id that is ${name} is reported as null`, () => {
        writeBots({}, { owner_id: owner, default_project: project })
        expect(status().config).toEqual({ owner_id: null, default_project: project })
      })
    }

    test('an empty owner_id is reported as written', () => {
      writeBots({}, { owner_id: '' })
      expect(status().config.owner_id).toBe('')
    })

    test('odd entries still produce JSON without the token', () => {
      put(inTarget('bots.json'), `{"test-one":"${TOKEN}","../x":{"token":"${TOKEN}"}}`)
      const out = status()
      expect(out.config).toEqual({ owner_id: null, default_project: null })
      expect(out.bots['test-one']).toMatchObject({ label: null, status: 'offline' })
    })
  })
})
