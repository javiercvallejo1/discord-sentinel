// doctor.sh: registry, projects, locks and the other first checks.
import { describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { outer, pathWithoutJq, useSentinelDir } from './test-helpers.ts'
import {
  REPO_PLUGIN,
  TOKEN,
  SHAPED,
  target,
  home,
  project,
  fakes,
  put,
  inTarget,
  fake,
  sibling,
  type Bot,
  writeBots,
  oneBot,
  trust,
  screens,
  doctor,
  useDoctorInstall,
} from './doctor-test-helpers.ts'

useSentinelDir()

describe('doctor.sh', () => {
  useDoctorInstall()

  describe('checks', () => {
    test('a healthy install has no FAIL and exits 0', () => {
      const r = doctor([], { direct: true })
      expect(r.lines.filter(l => l.startsWith('FAIL'))).toEqual([])
      expect(r.code).toBe(0)
      for (const line of r.lines) expect(line).toMatch(/^(PASS|WARN|FAIL) [a-z]+ — \S/)
      for (const id of ['deps', 'version', 'registry', 'project', 'trust', 'personality', 'lock', 'pin', 'plugins', 'memory', 'conversation', 'notes', 'relay', 'logs']) {
        expect([id, r.find('PASS', id).length]).toEqual([id, 1])
      }
      expect(r.find('WARN', 'service')).toEqual(['WARN service — skipped'])
      expect(existsSync(sibling('curl.args'))).toBe(false)
    })

    test('a freshly installed directory passes, checked by its deployed copy', () => {
      rmSync(target, { recursive: true })
      const install = Bun.spawnSync([join(import.meta.dir, 'install-daemon.sh'), REPO_PLUGIN], {
        env: {
          PATH: `${fakes}:${process.env.PATH ?? ''}`, HOME: home, SENTINEL_DIR: target,
          SENTINEL_SKIP_SERVICE: '1', SENTINEL_SKIP_DEPS: '1',
        },
        cwd: outer,
      })
      expect(install.exitCode).toBe(0)
      // The installer's own bots.json: no owner and no bots yet.
      const r = doctor()
      expect(r.lines.filter(l => l.startsWith('FAIL'))).toEqual([])
      expect(r.find('WARN', 'registry')).toEqual(
        ['WARN registry — _config.owner_id is not set; set it before adding a bot (/configure)'])
      expect(r.code).toBe(0)
    })

    test('SENTINEL_DIR overrides the directory of the script', () => {
      const elsewhere = sibling('elsewhere-doctor')
      copyFileSync(inTarget('doctor'), elsewhere)
      chmodSync(elsewhere, 0o755)
      const r = doctor([], { script: elsewhere, env: { SENTINEL_DIR: target } })
      expect(r.find('PASS', 'registry')).toHaveLength(1)
      expect(r.code).toBe(0)
    })

    test('a missing dependency fails deps', () => {
      const bin = pathWithoutJq()
      const r = doctor([], { path: bin })
      expect(r.find('FAIL', 'deps')[0]).toContain('jq')
      expect(r.code).toBe(1)
    })

    for (const [name, arrange, wanted] of [
      ['mode 0644', () => chmodSync(inTarget('bots.json'), 0o644), '0600'],
      ['no file', () => rmSync(inTarget('bots.json')), 'bots.json'],
      ['invalid JSON', () => put(inTarget('bots.json'), `{"test-one":{"token":"${TOKEN}",`), 'JSON'],
      ['no owner_id and a bot', () => writeBots({ 'test-one': { token: TOKEN, project } }, { owner_id: '' }),
        '_config.owner_id is not set, so every DM is ignored'],
      ['a null owner_id and a bot', () => writeBots({ 'test-one': { token: TOKEN, project } }, { owner_id: null }),
        '_config.owner_id is not set, so every DM is ignored'],
      ['no owner_id and only an invalid bot', () => writeBots({ '../x': { token: TOKEN } }, {}), 'owner_id'],
      ['an invalid bot name', () => writeBots({ '../x': { token: TOKEN } }), '../x'],
      ['a token as a bot name', () => writeBots({ [SHAPED]: { token: TOKEN } }), '[redacted]'],
      ['an entry that is not an object', () => put(inTarget('bots.json'),
        `{"_config":{"owner_id":"1"},"test-one":"${TOKEN}"}`), 'test-one'],
      ['a bot without a token', () => writeBots({ 'test-one': { project } }), 'token'],
    ] as const) {
      test(`registry fails on ${name}`, () => {
        arrange()
        const r = doctor()
        expect(r.find('FAIL', 'registry')).toHaveLength(1)
        expect(r.find('FAIL', 'registry')[0]).toContain(wanted)
        expect(r.code).toBe(1)
      })
    }

    for (const [name, config] of [['empty', { owner_id: '' }], ['absent', {}], ['null', { owner_id: null }]] as const) {
      test(`registry only warns about an ${name} owner_id while no bot is registered`, () => {
        writeBots({}, config)
        const r = doctor()
        expect(r.find('WARN', 'registry')).toHaveLength(1)
        expect(r.find('FAIL', 'registry')).toEqual([])
        expect(r.code).toBe(0)
      })
    }

    // A Discord id does not survive as a JSON number, and the daemon ignores one.
    for (const [name, owner] of [
      ['an unquoted number', 123456789012345678], ['zero', 0], ['a boolean', true], ['false', false],
      ['an array', ['1']], ['an object', { id: '1' }],
    ] as const) {
      for (const [registered, bots] of [
        ['with a bot', () => ({ 'test-one': { token: TOKEN, project } })], ['without bots', () => ({})],
      ] as const) {
        test(`registry fails on an owner_id that is ${name}, ${registered}`, () => {
          writeBots(bots() as Record<string, Bot>, { owner_id: owner })
          const r = doctor()
          expect(r.find('FAIL', 'registry')).toEqual(['FAIL registry — _config.owner_id must be a quoted string'])
          expect(r.find('WARN', 'registry')).toEqual([])
          expect(r.code).toBe(1)
        })
      }
    }

    test('registry warns about an unknown permission_mode', () => {
      oneBot({ permission_mode: 'atuo' })
      const r = doctor()
      expect(r.find('WARN', 'registry')[0]).toContain('atuo')
      expect(r.code).toBe(0)
    })

    test('a token pasted into another field is not printed', () => {
      oneBot({ project: `/nope/${TOKEN}`, permission_mode: SHAPED })
      doctor()
      doctor(['--status'])
    })

    test('a missing project fails', () => {
      oneBot({ project: sibling('gone') })
      const r = doctor()
      expect(r.find('FAIL', 'project')[0]).toContain('test-one')
      expect(r.code).toBe(1)
    })

    test('a bot without a project is checked against default_project', () => {
      writeBots({ 'test-one': { token: TOKEN } }, { owner_id: '1', default_project: project })
      expect(doctor().find('PASS', 'project')[0]).toContain(project)
    })

    test('without any project setting the check uses ~/Documents', () => {
      writeBots({ 'test-one': { token: TOKEN } })
      mkdirSync(join(home, 'Documents'))
      expect(doctor().find('PASS', 'project')[0]).toContain(join(home, 'Documents'))
    })

    test('trust is inherited from a trusted parent', () => {
      trust(sibling('projects'))
      expect(doctor().find('PASS', 'trust')).toHaveLength(1)
    })

    for (const [name, arrange] of [
      ['nothing above is trusted', () => trust(sibling('projects/other'), `${project}-2`, join(project, 'sub'))],
      ['the folder is listed as not accepted', () => put(join(home, '.claude.json'),
        JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: false } } }))],
      ['.claude.json is missing', () => rmSync(join(home, '.claude.json'))],
      ['.claude.json is broken', () => put(join(home, '.claude.json'), '{')],
    ] as const) {
      test(`trust warns when ${name}`, () => {
        arrange()
        const r = doctor()
        expect(r.find('WARN', 'trust')).toHaveLength(1)
        expect(r.find('WARN', 'trust')[0]).toContain(`run \`claude\` in ${project}`)
        expect(r.code).toBe(0)
      })
    }

    test('a missing personality warns', () => {
      rmSync(inTarget('personalities/test-one.md'))
      expect(doctor().find('WARN', 'personality')).toHaveLength(1)
    })

    for (const [name, pid, sessions, level] of [
      ['a live lock with its screen', 'live', ['claude-test-one'], 'PASS'],
      ['neither', null, [], 'PASS'],
      ["another bot's screen only", null, ['claude-test-one-2'], 'PASS'],
      ['a live lock without a screen', 'live', ['claude-test-one-2'], 'FAIL'],
      ['a screen without a lock', null, ['claude-test-one'], 'FAIL'],
      ['a screen with a dead lock', 'dead', ['claude-test-one'], 'FAIL'],
      ['a dead lock without a screen', 'dead', [], 'WARN'],
      ['a junk lock', 'junk', [], 'WARN'],
    ] as const) {
      test(`lock: ${name} is ${level}`, () => {
        if (pid) {
          const text = pid === 'live' ? String(process.pid) : pid === 'dead' ? '2147483000' : '0'
          put(inTarget('locks/test-one.lock'), text + '\n')
        }
        screens(...sessions)
        const r = doctor()
        expect(r.find(level, 'lock')).toHaveLength(1)
        expect(r.code).toBe(level === 'FAIL' ? 1 : 0)
      })
    }

    const settings = (content: string) => put(inTarget('run/test-one/settings.json'), content)
    const promptHook = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ command: "'/s/bot-hook.sh' prompt 'test-one'" }] }] } })
    const oldSession = (r: ReturnType<typeof doctor>) => r.lines.filter(l => l.includes('from before 2.3.0'))
    for (const [name, content, awake, warns] of [
      ['awake with the prompt hook', promptHook, true, false],
      ['awake without it', JSON.stringify({ hooks: { Stop: [] } }), true, true],
      ['awake with no settings file', null, true, true],
      ['awake with one that is not JSON', '{', true, true],
      ['asleep without it', '{}', false, false],
    ] as const) {
      test(`v243 a bot ${name} ${warns ? 'is warned about' : 'says nothing'}`, () => {
        if (awake) put(inTarget('locks/test-one.lock'), `${process.pid}\n`)
        if (content !== null) settings(content)
        screens(...(awake ? ['claude-test-one'] : []))
        const r = doctor()
        expect(oldSession(r)).toHaveLength(warns ? 1 : 0)
        if (warns) {
          expect(oldSession(r)[0]).toStartWith('WARN hooks — test-one: ')
          for (const word of ['/model, /effort, /status, /help', 'notes', '/sleep', 'conversation']) expect(oldSession(r)[0]).toContain(word)
        }
        expect(r.code).toBe(0)
      })
    }

    test('a screen listing that fails only warns', () => {
      put(inTarget('locks/test-one.lock'), String(process.pid))
      fake('screen', 'exit 1')
      const r = doctor()
      expect(r.find('WARN', 'lock')).toHaveLength(1)
      expect(r.code).toBe(0)
    })

    test('pin passes when the transcript exists and warns when it is gone', () => {
      const transcript = sibling('t.jsonl')
      put(inTarget('run/test-one/session.json'), JSON.stringify({ transcript_path: transcript }))
      put(transcript, '{}')
      expect(doctor().find('PASS', 'pin')).toHaveLength(1)
      rmSync(transcript)
      const r = doctor()
      expect(r.find('WARN', 'pin')[0]).toContain('fresh conversation')
      expect(r.code).toBe(0)
    })
  })
})
