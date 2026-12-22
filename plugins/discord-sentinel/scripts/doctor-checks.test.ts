// doctor.sh: the projects, notes, sessions, conversation, memory and plugins checks, and the rest.
import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { outer, useSentinelDir } from './test-helpers.ts'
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
  trust,
  REMEMBER,
  installedPlugin,
  installedIds,
  doctor,
  useDoctorInstall,
} from './doctor-test-helpers.ts'

useSentinelDir()

describe('doctor.sh', () => {
  useDoctorInstall()

  describe('checks', () => {

    const settings = (content: string) => put(inTarget('run/test-one/settings.json'), content)

    describe('the projects check', () => {
      const folder = (name: string) => {
        const path = join(outer, 'projects', name)
        mkdirSync(path, { recursive: true })
        return path
      }
      const lines = (r: ReturnType<typeof doctor>, id: string) => r.lines.filter(l => l.includes(` ${id} — `))

      for (const [name, extra] of [['absent', {}], ['null', { projects: null }], ['empty', { projects: {} }]] as const) {
        test(`${name}: nothing about projects, and one project line and one trust line as before`, () => {
          oneBot(extra)
          const r = doctor()
          expect(lines(r, 'projects')).toEqual([])
          expect(lines(r, 'project')).toHaveLength(1)
          expect(lines(r, 'trust')).toHaveLength(1)
        })
      }

      test('valid projects: one PASS naming them, and the project and trust checks run for every folder', () => {
        const alpha = folder('alpha'), beta = folder('beta')
        trust(project, alpha, beta)
        oneBot({ projects: { alpha, beta }, session_messages: 'accept' })
        const r = doctor()
        expect(lines(r, 'projects')).toEqual(['PASS projects — test-one: 2 projects besides default: alpha, beta'])
        expect(lines(r, 'project')).toEqual([
          `PASS project — test-one: ${project}`,
          `PASS project — test-one (project alpha): ${alpha}`,
          `PASS project — test-one (project beta): ${beta}`,
        ])
        expect(lines(r, 'trust')).toEqual([
          `PASS trust — test-one: ${project} is trusted`,
          `PASS trust — test-one (project alpha): ${alpha} is trusted`,
          `PASS trust — test-one (project beta): ${beta} is trusted`,
        ])
        expect(r.lines.filter(l => l.startsWith('WARN') || l.startsWith('FAIL'))).toEqual([expect.stringContaining('WARN service')])
        expect(r.code).toBe(0)
      })

      test('one project is "1 project", not "1 projects"', () => {
        const alpha = folder('alpha')
        trust(project, alpha)
        oneBot({ projects: { alpha } })
        expect(lines(doctor(), 'projects')).toEqual(['PASS projects — test-one: 1 project besides default: alpha'])
      })

      test('a folder Claude Code does not trust is a trust warning that names the folder and the project', () => {
        const alpha = folder('alpha')
        trust(project)
        oneBot({ projects: { alpha } })
        const r = doctor()
        expect(lines(r, 'trust').find(l => l.startsWith('WARN'))).toContain(`test-one (project alpha): ${alpha}`)
        expect(r.code).toBe(0)
      })

      test('a folder that does not exist: one warning, no project or trust line for it, never a failure', () => {
        const gone = join(outer, 'projects', 'gone')
        oneBot({ projects: { gone } })
        const r = doctor()
        expect(lines(r, 'projects').filter(l => l.startsWith('WARN'))).toEqual([
          `WARN projects — test-one: the folder of project gone does not exist (${gone}); switching to it will fail`,
        ])
        expect(lines(r, 'project')).toEqual([`PASS project — test-one: ${project}`])
        expect(lines(r, 'trust')).toHaveLength(1)
        expect(r.find('FAIL', 'project')).toEqual([])
        expect(r.code).toBe(0)
      })

      for (const [name, value] of [['a string', '/a'], ['a list', ['/a']], ['a number', 3], ['true', true]] as const) {
        test(`projects as ${name} is ignored with one warning`, () => {
          oneBot({ projects: value })
          const r = doctor()
          expect(lines(r, 'projects')).toEqual([`WARN projects — test-one: "projects" is not an object, so it is ignored`])
          expect(lines(r, 'project')).toHaveLength(1)
          expect(r.code).toBe(0)
        })
      }

      for (const bad of ['Alpha', 'a b', '-x', '_x', 'x'.repeat(33), '../x', 'a.b', 'ünï', '', 'a;b', "a'b"]) {
        test(`the name ${JSON.stringify(bad)} is ignored with one warning`, () => {
          const alpha = folder('alpha')
          trust(project, alpha)
          oneBot({ projects: { [bad]: alpha, ok: alpha } })
          const r = doctor()
          expect(lines(r, 'projects').filter(l => l.startsWith('WARN'))).toEqual([
            `WARN projects — test-one: project name ${JSON.stringify(bad)} is not valid (lower case letters, digits, - and _, at most 32, starting with a letter or digit), so it is ignored`,
          ])
          // the valid one next to it is still checked
          expect(lines(r, 'project')).toContain(`PASS project — test-one (project ok): ${alpha}`)
        })
      }

      test('a name of 32 characters is valid', () => {
        const alpha = folder('alpha')
        trust(project, alpha)
        oneBot({ projects: { ['a'.repeat(32)]: alpha } })
        expect(lines(doctor(), 'projects').filter(l => l.startsWith('WARN'))).toEqual([])
      })

      test('"default" cannot be listed: it is the bot\'s own project', () => {
        const alpha = folder('alpha')
        oneBot({ projects: { default: alpha } })
        const r = doctor()
        expect(lines(r, 'projects')).toEqual([
          'WARN projects — test-one: "default" is the bot\'s own project and cannot be listed in "projects", so that entry is ignored',
        ])
        expect(lines(r, 'project')).toHaveLength(1)
      })

      for (const [name, value] of [
        ['relative', 'sub/dir'], ['dot', '.'], ['home shorthand', '~/x'], ['empty', ''], ['a number', 5], ['null', null], ['a list', ['/a']], ['an object', {}],
      ] as const) {
        test(`a ${name} folder is ignored with one warning`, () => {
          oneBot({ projects: { alpha: value } })
          const r = doctor()
          expect(lines(r, 'projects')).toEqual([
            `WARN projects — test-one: project alpha must be an absolute folder path (got ${JSON.stringify(value)}), so it is ignored`,
          ])
          expect(lines(r, 'project')).toHaveLength(1)
        })
      }

      test('a token pasted into a name or a folder is not printed', () => {
        oneBot({ projects: { [SHAPED]: '/a', alpha: TOKEN } })
        const r = doctor()
        expect(lines(r, 'projects').filter(l => l.startsWith('WARN'))).toHaveLength(2)
      })

      test('each bot is judged on its own', () => {
        const alpha = folder('alpha')
        trust(project, alpha)
        writeBots({
          'test-one': { token: TOKEN, project, projects: { alpha } },
          'test-two': { token: TOKEN, project },
          'test-three': { token: TOKEN, project, projects: 'x' },
        })
        const r = doctor()
        expect(lines(r, 'projects').map(l => l.slice(0, 40))).toEqual([
          'PASS projects — test-one: 1 project besi',
          'WARN projects — test-three: "projects" i',
        ])
      })
    })

    describe('the notes check', () => {
      const notesDir = () => inTarget('run/test-one/notes')
      const ID = (n: number) => `${String(n).padStart(13, '0')}-0000000a`
      const place = (id: string, extra: Record<string, unknown> = {}, name = `${id}.json`) =>
        put(join(notesDir(), name), JSON.stringify(
          { id, due: Date.UTC(2030, 0, 2, 3, 4), created: 1, from: 'bot', origin: '', text: 'x', ...extra }))
      const run = () => doctor([], { env: { TZ: 'Asia/Kolkata' } })
      const notes = (r: ReturnType<typeof doctor>) => r.lines.filter(l => / notes — /.test(l))

      test('no folder and an empty folder both mean no notes pending', () => {
        expect(notes(run())).toEqual(['PASS notes — test-one: no notes pending'])
        mkdirSync(notesDir(), { recursive: true })
        put(join(notesDir(), `.tmp-${ID(1)}`), '{')
        expect(notes(run())).toEqual(['PASS notes — test-one: no notes pending'])
      })

      test('counts the pending notes and says when the next is due, in local time', () => {
        place(ID(1), { due: Date.UTC(2031, 0, 1) })
        place(ID(2))
        const r = run()
        expect(notes(r)).toEqual(['PASS notes — test-one: 2 pending, next due 2030-01-02 08:34'])
        expect(r.code).toBe(0)
      })

      test('warns about files that are not notes, instead of passing', () => {
        place(ID(1))
        place(ID(2), { from: 'x' })
        put(join(notesDir(), 'stray.txt'), 'x')
        const r = run()
        expect(notes(r)).toEqual(['WARN notes — test-one: 2 file(s) in run/test-one/notes are not valid notes'])
        expect(r.code).toBe(0)
      })

      test('counts the notes set aside apart, in one more line', () => {
        place(ID(1), {}, `${ID(1)}.json.failed`)
        place(ID(2), {}, `${ID(2)}.json.failed`)
        const SET_ASIDE = 'WARN notes — test-one: 2 note(s) were set aside after failed wakes (run/test-one/notes/*.failed)'
        expect(notes(run())).toEqual(['PASS notes — test-one: no notes pending', SET_ASIDE])
        put(join(notesDir(), 'x.failed'), 'x')
        expect(notes(run())).toEqual(['WARN notes — test-one: 1 file(s) in run/test-one/notes are not valid notes', SET_ASIDE])
      })
    })

    describe('the sessions check', () => {
      const sessions = (r: ReturnType<typeof doctor>) => r.lines.filter(l => / sessions — /.test(l))
      const WARNING = 'WARN sessions — test-one: a message from a session in another permission mode waits in a dialog nobody sees; set session_messages to "accept" or "refuse" in bots.json'
      for (const [name, extra, wanted] of [
        ['accept', { session_messages: 'accept' }, 'PASS sessions — test-one: messages from your other sessions are delivered'],
        ['refuse', { session_messages: 'refuse' }, 'PASS sessions — test-one: messages from other sessions are refused'],
        ['absent', {}, WARNING],
        ['another word', { session_messages: 'yes' }, WARNING],
        ['another case', { session_messages: 'Accept' }, WARNING],
        ['a list', { session_messages: ['accept'] }, WARNING],
        ['a trailing newline', { session_messages: 'accept\n' }, WARNING],
      ] as const) {
        test(`${name}`, () => {
          oneBot(extra)
          const r = doctor()
          expect(sessions(r)).toEqual([wanted])
          expect(r.code).toBe(0)
        })
      }
    })

    describe('the conversation check', () => {
      const lines = (r: ReturnType<typeof doctor>) => r.lines.filter(l => / conversation — /.test(l))

      for (const [name, value] of [
        ['text', '8'], ['text that holds a token', TOKEN], ['zero', 0], ['a negative number', -2], ['a list', [8]],
        ['an object', { hours: 8 }], ['true', true], ['false', false], ['empty text', ''],
      ] as const) {
        test(`warns that ${name} is ignored and the conversation never expires`, () => {
          oneBot({ new_conversation_after_hours: value })
          const r = doctor()
          expect(r.find('WARN', 'conversation')).toEqual([
            'WARN conversation — test-one: new_conversation_after_hours is not a number above 0, so it is ignored and the conversation never expires',
          ])
          expect(r.code).toBe(0)
        })
      }

      for (const [name, extra] of [['absent', {}], ['null', { new_conversation_after_hours: null }]] as const) {
        test(`${name} is not a warning, and says the conversation never expires`, () => {
          oneBot(extra)
          const r = doctor()
          expect(r.find('WARN', 'conversation')).toEqual([])
          expect(lines(r)).toEqual(['PASS conversation — test-one: a saved conversation never expires'])
        })
      }

      for (const hours of [8, 0.5, 1e6]) {
        test(`${hours} hours is accepted and stated`, () => {
          oneBot({ new_conversation_after_hours: hours })
          const r = doctor()
          expect(r.find('WARN', 'conversation')).toEqual([])
          expect(lines(r)).toEqual([`PASS conversation — test-one: a saved conversation unused for more than ${hours} hours starts a new one`])
        })
      }

      test('each bot is judged on its own, and an invalid name is left to the registry check', () => {
        writeBots({
          'test-one': { token: TOKEN, project, new_conversation_after_hours: 'x' },
          'test-two': { token: TOKEN, project, new_conversation_after_hours: 4 },
        })
        const r = doctor()
        expect(r.find('WARN', 'conversation')).toHaveLength(1)
        expect(r.find('WARN', 'conversation')[0]).toContain('test-one')
        expect(r.find('PASS', 'conversation')).toEqual([expect.stringContaining('test-two')])
      })
    })

    describe('the memory check', () => {
      const file = () => join(home, '.claude', 'plugins', 'installed_plugins.json')
      const settings = () => join(home, '.claude', 'settings.json')
      const memory = (r: ReturnType<typeof doctor>) => r.lines.filter(l => / memory — /.test(l))
      const INSTALL_TEXT = 'FAIL memory — the remember plugin is not installed, so bots keep no memory between conversations. Install it: claude plugin install remember@claude-plugins-official'

      test('installed and not turned off passes, once, with the fixed text', () => {
        const r = doctor()
        expect(memory(r)).toEqual(['PASS memory — the remember plugin is installed and every bot session keeps it'])
        expect(r.code).toBe(0)
      })

      test('it is reported once however many bots there are, and with none', () => {
        writeBots({ 'test-one': { token: TOKEN, project }, 'test-two': { token: TOKEN, project } })
        expect(memory(doctor())).toHaveLength(1)
        writeBots({})
        expect(memory(doctor())).toHaveLength(1)
      })

      test('not installed fails with the install command, and the run exits 1', () => {
        installedIds('discord@claude-plugins-official')
        const r = doctor()
        expect(memory(r)).toEqual([INSTALL_TEXT])
        expect(r.code).toBe(1)
      })

      test('another marketplace\'s remember does not count as installed', () => {
        installedIds('remember@mkt-a')
        expect(memory(doctor())).toEqual([INSTALL_TEXT])
      })

      test('installed but turned off in settings.json fails, naming the file', () => {
        put(settings(), JSON.stringify({ enabledPlugins: { [REMEMBER]: false } }))
        const r = doctor()
        expect(memory(r)).toEqual([`FAIL memory — the remember plugin is installed but turned off in ${settings()}, so bots keep no memory between conversations. Turn it on: claude plugin enable remember@claude-plugins-official`])
        expect(r.code).toBe(1)
      })

      for (const [name, content] of [
        ['true', { enabledPlugins: { [REMEMBER]: true } }],
        ['another plugin turned off', { enabledPlugins: { 'other@x': false } }],
        ['no enabledPlugins', {}],
        ['enabledPlugins a list', { enabledPlugins: [] }],
        ['the value the string "false"', { enabledPlugins: { [REMEMBER]: 'false' } }],
        ['the value null', { enabledPlugins: { [REMEMBER]: null } }],
        ['another marketplace turned off', { enabledPlugins: { 'remember@mkt-a': false } }],
      ] as const) {
        test(`settings.json with ${name} is not turned off`, () => {
          put(settings(), JSON.stringify(content))
          expect(memory(doctor())).toEqual(['PASS memory — the remember plugin is installed and every bot session keeps it'])
        })
      }

      for (const [name, write] of [
        ['missing', () => {}],
        ['not JSON', () => put(settings(), '{')],
        ['a list', () => put(settings(), '[]')],
        ['empty', () => put(settings(), '')],
        ['a directory', () => mkdirSync(settings(), { recursive: true })],
      ] as const) {
        test(`a ${name} settings.json counts as not turned off`, () => {
          write()
          const r = doctor()
          expect(memory(r)).toEqual(['PASS memory — the remember plugin is installed and every bot session keeps it'])
          expect(r.code).toBe(0)
        })
      }

      test('a settings.json that is a FIFO does not hang the run, and counts as not turned off', () => {
        mkdirSync(join(home, '.claude'), { recursive: true })
        Bun.spawnSync(['mkfifo', settings()])
        try {
          const r = doctor()
          expect(r.code).toBe(0)
          expect(memory(r)).toHaveLength(1)
        } finally {
          Bun.spawnSync(['bash', '-c', 'exec 3<>"$1"', 'x', settings()], { timeout: 5000 })
        }
      }, 30000)

      for (const [name, write] of [
        ['missing', () => rmSync(file())],
        ['not JSON', () => put(file(), '{')],
        ['without a plugins object', () => put(file(), '{"plugins":[]}')],
        ['a directory', () => { rmSync(file()); mkdirSync(file(), { recursive: true }) }],
      ] as const) {
        test(`an installed plugins file that is ${name} warns, naming the file, and does not fail`, () => {
          write()
          put(settings(), JSON.stringify({ enabledPlugins: { [REMEMBER]: false } }))
          const r = doctor()
          expect(memory(r)).toEqual([`WARN memory — the installed plugins cannot be read (${file()}), so it cannot be told whether the remember plugin is installed`])
          expect(r.find('FAIL', 'memory')).toEqual([])
        })
      }

      test('an installed plugins file that is a FIFO does not hang the run', () => {
        rmSync(file())
        Bun.spawnSync(['mkfifo', file()])
        try {
          const r = doctor()
          expect(memory(r)).toHaveLength(1)
          expect(memory(r)[0]).toStartWith('WARN memory')
        } finally {
          Bun.spawnSync(['bash', '-c', 'exec 3<>"$1"', 'x', file()], { timeout: 5000 })
        }
      }, 30000)

      test('--status has no new field', () => {
        expect(doctor(['--status']).stdout).not.toContain('memory')
      })
    })

    describe('the plugins check', () => {
      const INSTALLED = ['discord@claude-plugins-official', REMEMBER, 'remember@mkt-a', 'tools@mkt-a', 'tools@mkt-b', 'other@mkt-a']
      const check = (plugins: unknown, installed: string[] | null = INSTALLED) => {
        if (installed) installedIds(...installed)
        else rmSync(join(home, '.claude', 'plugins', 'installed_plugins.json'))
        oneBot(plugins === undefined ? {} : { plugins })
        return doctor()
      }
      const lines = (r: ReturnType<typeof doctor>) => r.lines.filter(l => / plugins — /.test(l))

      test('a bot without the key is not restricted', () => {
        const r = check(undefined)
        expect(lines(r)).toEqual([expect.stringMatching(/^PASS plugins — test-one: .*every installed plugin/)])
        expect(r.code).toBe(0)
      })

      for (const [name, entries] of [
        ['a full id', ['tools@mkt-a']],
        ['a bare name matching two ids', ['tools']],
        ['both forms and the channel plugin', ['discord', 'remember@mkt-a', 'tools', 'other']],
      ] as const) {
        test(`${name} matches without a warning`, () => {
          const r = check([...entries])
          expect(lines(r).every(l => l.startsWith('PASS'))).toBe(true)
          expect(lines(r).length).toBeGreaterThan(0)
          expect(r.code).toBe(0)
        })
      }

      for (const [name, entry] of [
        ['a name that is not installed', 'nope'],
        ['a marketplace that is not the installed one', 'tools@mkt-c'],
        ['a bare name given with a trailing space', 'tools '],
        ['another case', 'Tools'],
        ['an empty entry', ''],
      ] as const) {
        test(`warns for ${name}`, () => {
          const r = check(['remember', entry])
          expect(r.find('WARN', 'plugins')).toEqual([
            `WARN plugins — test-one: ${JSON.stringify(entry)} matches no installed plugin`,
          ])
          expect(r.code).toBe(0)
        })
      }

      test('warns once for each entry that matches nothing', () => {
        const r = check(['x', 'y@z', 'tools'])
        expect(r.find('WARN', 'plugins')).toHaveLength(2)
      })

      test('an empty list keeps the channel plugin and remember, and never mentions memory capture being off', () => {
        const r = check([])
        expect(r.find('WARN', 'plugins')).toEqual([])
        expect(lines(r)).toEqual(['PASS plugins — test-one: keeps 2 of 7 installed plugins'])
        expect(r.stdout).not.toContain('memory capture')
        expect(r.code).toBe(0)
      })

      test('remember is counted as kept whatever the list names, and nothing about it is said', () => {
        for (const entries of [[], ['tools'], ['remember'], ['remember@mkt-a']]) {
          const text = lines(check(entries)).join('\n')
          expect(text).not.toContain('memory capture')
          expect(text).not.toContain('not kept')
        }
        // list [tools] keeps discord, remember (official) and the two tools
        expect(lines(check(['tools']))).toEqual(['PASS plugins — test-one: keeps 4 of 7 installed plugins'])
      })

      test('another marketplace\'s remember is kept only when the list names it', () => {
        expect(lines(check([])).join('\n')).toContain('keeps 2 of 7')
        expect(lines(check(['remember@mkt-a'])).join('\n')).toContain('keeps 3 of 7')
        expect(lines(check(['remember'])).join('\n')).toContain('keeps 3 of 7')
      })

      test('with remember not installed the kept count is only what is installed', () => {
        expect(lines(check([], ['discord@claude-plugins-official', 'tools@mkt-a'])).join('\n')).toContain('keeps 1 of 3')
      })

      for (const [name, value] of [
        ['a string', 'tools'], ['an object', { tools: true }], ['a number', 3], ['a list with a number', ['tools', 3]],
        ['a list with null', [null]],
      ] as const) {
        test(`warns that ${name} is not a list of names, and that nothing is restricted`, () => {
          const r = check(value)
          expect(r.find('WARN', 'plugins')).toEqual([expect.stringContaining('not a list of names')])
          expect(r.find('WARN', 'plugins')[0]).toContain('not restricted')
          expect(r.code).toBe(0)
        })
      }

      test('warns that the restriction is not applied when the installed plugins cannot be read', () => {
        const r = check(['tools'], null)
        expect(r.find('WARN', 'plugins')).toEqual([expect.stringContaining('cannot be read')])
        expect(r.find('WARN', 'plugins')[0]).toContain('not applied')
        const file = join(home, '.claude', 'plugins', 'installed_plugins.json')
        put(file, '{')
        expect(doctor().find('WARN', 'plugins')).toHaveLength(1)
        put(file, '{"plugins":[]}')
        expect(doctor().find('WARN', 'plugins')).toHaveLength(1)
      })

      test('a bot without the key needs no installed list', () => {
        const r = check(undefined, null)
        expect(r.find('WARN', 'plugins')).toEqual([])
      })

      test('an entry that holds a token is not printed', () => {
        const r = check([TOKEN, SHAPED])
        expect(r.find('WARN', 'plugins')).toHaveLength(2)
      })

      test('each bot gets its own lines', () => {
        installedIds(...INSTALLED)
        writeBots({
          'test-one': { token: TOKEN, project, plugins: ['nope'] },
          'test-two': { token: TOKEN, project, plugins: [] },
          'test-three': { token: TOKEN, project },
        })
        const out = lines(doctor())
        expect(out.filter(l => l.includes('test-one')).some(l => l.startsWith('WARN'))).toBe(true)
        expect(out.filter(l => l.includes('test-two'))).toHaveLength(1)
        expect(out.filter(l => l.includes('test-three'))).toHaveLength(1)
      })
    })

    test('a reset marker is a healthy pin and says what happens next', () => {
      put(inTarget('run/test-one/session.json'), '{"reset":true,"at":"2026-12-02T00:00:00Z"}')
      const r = doctor()
      expect(r.find('PASS', 'pin')).toEqual(['PASS pin — test-one: a new conversation starts on the next message'])
      expect(r.find('WARN', 'pin')).toEqual([])
      expect(r.code).toBe(0)
    })

    test('a pin chosen with /continue says what the next message does', () => {
      const transcript = sibling('t.jsonl')
      put(transcript, '{}')
      put(inTarget('run/test-one/session.json'), JSON.stringify({ transcript_path: transcript, source: 'continue' }))
      const r = doctor()
      expect(r.find('PASS', 'pin')).toEqual(
        ['PASS pin — test-one: the next message picks up a conversation chosen with /continue'])
      expect(r.find('WARN', 'pin')).toEqual([])
      expect(r.code).toBe(0)
    })

    test('a pin chosen with /continue whose transcript is gone warns as any other', () => {
      put(inTarget('run/test-one/session.json'), '{"source":"continue","transcript_path":"/nope/t.jsonl"}')
      expect(doctor().find('WARN', 'pin')[0]).toContain("transcript is missing")
    })

    test('a pin from a session keeps the usual wording', () => {
      const transcript = sibling('t.jsonl')
      put(transcript, '{}')
      put(inTarget('run/test-one/session.json'), JSON.stringify({ transcript_path: transcript, source: 'resume' }))
      expect(doctor().find('PASS', 'pin')).toEqual(['PASS pin — test-one: saved conversation found'])
    })

    test('a marker that is not a reset is still judged by its transcript', () => {
      put(inTarget('run/test-one/session.json'), '{"reset":false,"transcript_path":"/nope/t.jsonl"}')
      expect(doctor().find('WARN', 'pin')).toHaveLength(1)
      put(inTarget('run/test-one/session.json'), '{"reset":"yes"}')
      expect(doctor().find('WARN', 'pin')).toHaveLength(1)
    })

    test('relay is not checked under the skip switch', () => {
      oneBot({ permission_mode: 'auto' })
      expect(doctor().find('WARN', 'relay')[0]).toContain('skipped')
    })

    test('bypassPermissions needs no relay', () => {
      oneBot({ permission_mode: 'bypassPermissions' })
      expect(doctor().find('PASS', 'relay')).toHaveLength(1)
    })

    test('the relay version comparison', () => {
      const older = (version: string) => Bun.spawnSync(['bash', '-c',
        `eval "$(sed -n '/^version_older()/,/^}/p' "$1")"; version_older "$2" 2.1.234`,
        'x', inTarget('doctor'), version]).exitCode === 0
      for (const v of ['2.1.233', '2.1.99', '2.0.999', '1.9.999']) expect([v, older(v)]).toEqual([v, true])
      for (const v of ['2.1.234', '2.1.333', '2.2.0', '3.0.0', '2.1.1000']) expect([v, older(v)]).toEqual([v, false])
    })

    for (const [name, arrange] of [
      ['the installed plugin is newer', () => installedPlugin(['2.1.0', '2026-12-01T00:00:00Z'])],
      ['the latest of two entries differs', () => installedPlugin(
        ['2.0.0', '2026-11-01T00:00:00Z'], ['2.1.0', '2026-12-01T00:00:00Z'])],
    ] as const) {
      test(`version warns to run /update when ${name}`, () => {
        arrange()
        expect(doctor().find('WARN', 'version')[0]).toContain('/update')
      })
    }

    test('version picks the entry updated last', () => {
      installedPlugin(['2.0.0', '2026-12-01T00:00:00Z'], ['1.0.0', '2026-11-01T00:00:00Z'])
      expect(doctor().find('PASS', 'version')).toHaveLength(1)
    })

    for (const [name, content] of [['the file', null], ['the entry', '{"plugins":{"remember@claude-plugins-official":[]}}'], ['valid JSON', '{']] as const) {
      test(`version only warns without ${name}`, () => {
        const file = join(home, '.claude', 'plugins', 'installed_plugins.json')
        if (content === null) rmSync(file)
        else put(file, content)
        const r = doctor()
        expect(r.find('WARN', 'version')).toHaveLength(1)
        expect(r.code).toBe(0)
      })
    }

    test('a token in a log fails, naming the file and not the token', () => {
      put(inTarget('logs/sentinel-2026-12-01.log'), `x\0\nlogin failed: ${SHAPED}\n`)
      put(inTarget('logs/old dir/b.txt'), SHAPED)
      put(inTarget('logs/clean.log'), 'fine\n')
      const r = doctor()
      const failed = r.find('FAIL', 'logs').join('\n')
      expect(r.find('FAIL', 'logs')).toHaveLength(2)
      expect(failed).toContain('sentinel-2026-12-01.log')
      expect(failed).toContain('old dir/b.txt')
      expect(failed).toContain('Developer Portal')
      expect(failed).not.toContain('clean.log')
      expect(r.code).toBe(1)
    })

    test('a logs directory that is not private fails', () => {
      chmodSync(inTarget('logs'), 0o755)
      const r = doctor()
      expect(r.find('FAIL', 'logs')[0]).toContain('0700')
      expect(r.code).toBe(1)
    })

    for (const [name, env, level] of [
      ['200', { FAKE_HTTP: '200' }, 'PASS'],
      ['401', { FAKE_HTTP: '401' }, 'FAIL'],
      ['503', { FAKE_HTTP: '503' }, 'WARN'],
      ['no connection', { FAKE_HTTP: '000', FAKE_CURL_EXIT: '7' }, 'WARN'],
    ] as const) {
      test(`--online: ${name} is ${level}`, () => {
        const r = doctor(['--online'], { env })
        expect(r.find(level, 'online')).toHaveLength(1)
        expect(r.code).toBe(level === 'FAIL' ? 1 : 0)
        if (name === '401') expect(r.find(level, 'online')[0]).toContain('token rejected by Discord')
        const args = readFileSync(sibling('curl.args'), 'utf8')
        expect(args).toContain('https://discord.com/api/v10/users/@me')
        expect(args).toContain('--max-time 10')
        // The token travels on stdin, not on the command line.
        expect(args).not.toContain(TOKEN)
        expect(args).toContain('--config -')
        expect(readFileSync(sibling('curl.stdin'), 'utf8')).toBe(`header = "Authorization: Bot ${TOKEN}"\n`)
      })
    }

    test('an unknown flag is refused', () => {
      expect(doctor(['--nope']).code).toBe(2)
    })
  })
})
