import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const PLUGIN_ROOT = import.meta.dir
const REPO_ROOT = join(PLUGIN_ROOT, '..', '..')
const COMMANDS_DIR = join(PLUGIN_ROOT, 'commands')

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

function frontmatter(markdown: string): string {
  return markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
}

const { MESSAGES, renderMessage } = await import('./sentinel/sentinel.ts')

describe('plugin manifests', () => {
  test('no command uses the ignored allowed_tools key', () => {
    const files = readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.md'))
    expect(files.length).toBeGreaterThan(0)

    const invalid = files.filter(f =>
      /^allowed_tools:/m.test(frontmatter(readFileSync(join(COMMANDS_DIR, f), 'utf8'))),
    )
    expect(invalid).toEqual([])
  })

  test('no command pre-approves an unscoped Bash, Write, Edit or Read', () => {
    const files = readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.md'))

    const unsafe = files.filter(f => {
      const meta = frontmatter(readFileSync(join(COMMANDS_DIR, f), 'utf8'))
      // The key is optional: without it nothing is pre-approved.
      if (!/^allowed-tools:/m.test(meta)) return false
      // The list must sit on the key's own line, so that this check sees all of it.
      const tools = meta.match(/^allowed-tools:[ \t]*(\S.*)$/m)?.[1]
      return !tools || /\b(Bash|Write|Edit|Read)\b(?!\()/.test(tools)
    })
    expect(unsafe).toEqual([])
  })

  test('the doctor command exists', () => {
    expect(existsSync(join(COMMANDS_DIR, 'doctor.md'))).toBe(true)
  })

  test('no command mentions a removed runtime file', () => {
    const files = readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.md'))

    const stale = files.filter(f =>
      /sentinel-lock\.sh|session-start-hook\.sh/.test(readFileSync(join(COMMANDS_DIR, f), 'utf8')),
    )
    expect(stale).toEqual([])
  })

  // bots.json holds the bot tokens: commands read state through `doctor --status`.
  test('no command reads bots.json itself', () => {
    const files = readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.md'))

    const readers = files.flatMap(f => {
      const markdown = readFileSync(join(COMMANDS_DIR, f), 'utf8')
      const shell = [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]).join('\n')
      return shell
        .replace(/\\\n/g, ' ')
        .split('\n')
        .filter(line => {
          if (/\bcat\b.*bots\.json/.test(line)) return true
          // An edit sends jq's output to the temp file, so it prints nothing.
          return /\bjq\b.*bots\.json/.test(line) && !/>\s*bots\.json\.tmp\b/.test(line)
        })
        .map(line => `${f}: ${line.trim()}`)
    })
    expect(readers).toEqual([])
  })

  test('every file listed in runtime-files.txt exists', () => {
    const sources = readFileSync(join(PLUGIN_ROOT, 'sentinel', 'runtime-files.txt'), 'utf8')
      .split('\n')
      .map(line => line.replace(/#.*/, '').split('\t')[0].trim())
      .filter(Boolean)
    expect(sources.length).toBeGreaterThan(0)
    expect(sources.filter(source => !existsSync(join(PLUGIN_ROOT, source)))).toEqual([])
  })

  test('the plugin ships no global hooks', () => {
    expect(existsSync(join(PLUGIN_ROOT, 'hooks'))).toBe(false)
  })

  test('the repository has a LICENSE', () => {
    expect(existsSync(join(REPO_ROOT, 'LICENSE'))).toBe(true)
  })

  test('the README documents every per-bot setting', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const keys = [
      'token', 'label', 'project', 'model', 'effort', 'permission_mode',
      'idle_timeout_minutes', 'timeout_hours', 'approval_channel', 'auto_recover_rate_limit',
      'plugins', 'new_conversation_after_hours', 'projects', 'session_messages',
    ]
    expect(keys.filter(key => !readme.includes(`\`${key}\``))).toEqual([])
  })

  test('CHANGELOG.md has a heading for the current version', () => {
    const { version } = readJson(join(PLUGIN_ROOT, 'package.json'))
    const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
    expect(changelog.split('\n').some(line => line.startsWith(`## [${version}]`))).toBe(true)
  })

  test('the newest CHANGELOG.md entry is the current version', () => {
    const { version } = readJson(join(PLUGIN_ROOT, 'package.json'))
    const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
    const first = changelog.split('\n').find(line => line.startsWith('## ['))
    expect(first?.startsWith(`## [${version}]`)).toBe(true)
  })

  test('the README documents the commands you can send a bot', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const section = readme.split(/^## /m).find(s => s.startsWith('Commands you can send a bot'))
    expect(section).toBeDefined()
    expect(['/sleep', '/new', '/continue', '/project', '/notes', '/notes clear', '/compact', '/goal'].filter(command => !section!.includes(`\`${command}`))).toEqual([])
  })

  test('the README has a section on limiting a bot\'s plugins', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const section = readme.split(/^## /m).find(s => s.startsWith('Limiting a bot\'s plugins'))
    expect(section).toBeDefined()
    for (const needle of ['remember', 'Discord', '[]']) expect(section).toContain(needle)
  })

  // `remember` is required: what gives a bot its memory between conversations.
  describe('the remember plugin is documented as required', () => {
    const text = (path: string) => readFileSync(join(PLUGIN_ROOT, path), 'utf8')
    const id = 'remember@claude-plugins-official'

    test('/install installs it instead of asking', () => {
      const install = text('commands/install.md')
      expect(install).toContain(`claude plugin install ${id}`)
      expect(install).not.toMatch(/optional/i)
      expect(install).not.toContain('Want me to install it')
    })

    test('/configure never offers it as a choice', () => {
      expect(text('commands/configure.md')).toMatch(/Discord channel plugin and `remember` are always kept/)
    })

    test('/doctor describes the memory check and no longer the not-kept note', () => {
      const doctor = text('commands/doctor.md')
      expect(doctor).toMatch(/^\| `memory` \|/m)
      expect(doctor).not.toContain('not kept')
      expect(doctor).not.toContain('left out')
    })

    test('both READMEs list it as required, and the plugins section explains per-folder memory', () => {
      const root = text('../../README.md')
      expect(root).not.toContain('Leaving out `remember`')
      expect(root).toContain('| `[]` | Only the Discord channel plugin and `remember`. |')
      expect(root).toContain('context7')
      expect(root).not.toContain('["remember"')
      expect(text('README.md')).toContain('remember')
    })

    // doctor.md follows the doctor script: the commands and the wording it quotes come from it.
    describe('doctor.md matches doctor.sh', () => {
      const script = text('scripts/doctor.sh')
      const row = (id: string) => text('commands/doctor.md').split('\n').find(line => line.startsWith(`| \`${id}\` |`)) ?? ''

      test('the memory row has the three levels, both fix commands and the settings file', () => {
        const messages = [...script.matchAll(/report (PASS|WARN|FAIL) memory "([^"]*)"/g)].map(m => ({ level: m[1], text: m[2] }))
        expect(messages.map(m => m.level).sort()).toEqual(['FAIL', 'FAIL', 'PASS', 'WARN'])
        const memory = row('memory')
        expect(memory).not.toBe('')
        for (const level of ['PASS', 'WARN', 'FAIL']) expect(memory).toContain(`\`${level}\``)
        const commands = messages.flatMap(m => m.text.match(/claude plugin (?:install|enable) \S+/g) ?? [])
        expect(commands.length).toBe(2)
        for (const command of commands) expect(memory).toContain(`\`${command}\``)
        expect(memory).toContain('~/.claude/settings.json')
      })

      test('the plugins row uses the wording the script prints', () => {
        const plugins = row('plugins')
        for (const fragment of ['not a list of names', 'cannot be read', 'matches no installed plugin', 'keeps']) {
          expect(script).toContain(fragment)
        }
        for (const fragment of ['not a list of names', 'cannot be read', 'keeps', 'matches no installed plugin']) {
          expect(plugins).toContain(fragment)
        }
      })

      test('neither the script nor the docs say memory capture is off', () => {
        expect(script).not.toContain('memory capture is off')
        expect(text('commands/doctor.md')).not.toContain('memory capture is off')
        expect(text('../../README.md')).not.toContain('memory capture is off')
      })
    })

    test('/update installs it when the doctor reports the memory failure', () => {
      const update = text('commands/update.md')
      expect(update).toMatch(/`memory`[^\n]*FAIL|FAIL[^\n]*`memory`/)
      expect(update).toContain(`claude plugin install ${id}`)
      expect(update).toContain('Remember plugin')
      expect(update).not.toMatch(/block/i)
    })

    test('the README upgrade notes mention the memory failure and the install command', () => {
      const root = text('../../README.md')
      const section = root.split(/^## /m).find(s => s.startsWith('Upgrading from 2.0'))
      expect(section).toBeDefined()
      for (const needle of ['memory', `claude plugin install ${id}`]) expect(section).toContain(needle)
    })

    test('the docs spell the install command one way', () => {
      const files = ['../../README.md', 'README.md', '../../CHANGELOG.md', ...readdirSync(COMMANDS_DIR).map(f => `commands/${f}`)]
      expect(files.filter(f => /claude plugins (install|list)/.test(text(f)))).toEqual([])
    })

    // remember stores memory per folder, except that git worktrees of a repository share it.
    test('the per-folder memory sentence names the worktree exception', () => {
      for (const path of ['../../README.md', '../../CHANGELOG.md']) {
        const doc = text(path)
        expect(doc).toContain('`remember` stores memory per folder')
        expect(doc).toContain("git worktrees of one repository share that repository's memory")
        expect(doc).toContain('unless two projects are worktrees of the same repository')
        expect(doc).not.toContain('Memory is stored per folder, so each project of a bot has its own')
      }
    })

    test('the changelog says it is required', () => {
      const changelog = text('../../CHANGELOG.md').split('## [2.0.0]')[0]
      expect(changelog).toMatch(/`remember`[^\n]*required|required[^\n]*`remember`/)
      expect(changelog).not.toContain('Leaving out `remember`')
      expect(changelog).not.toContain('`[]` keeps only Discord')
    })
  })

  test('/configure offers the plugins and the conversation setting, from doctor --status', () => {
    const configure = readFileSync(join(COMMANDS_DIR, 'configure.md'), 'utf8')
    for (const needle of ['plugins', 'new_conversation_after_hours', 'installed_plugins', 'projects', 'current_project']) {
      expect(configure).toContain(needle)
    }
  })

  test('/bots shows the conversation state and the kept plugins', () => {
    const bots = readFileSync(join(COMMANDS_DIR, 'bots.md'), 'utf8')
    for (const needle of ['conversation', 'plugins', 'current_project']) expect(bots).toContain(needle)
  })

  // The plugin list comes from `doctor --status`; only /update reads that file, for installPath.
  // The replies are quoted from the daemon, so that a change there shows up here.
  test('the README quotes the /new and /sleep replies as the daemon sends them', async () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    for (const key of ['new_done', 'already_idle', 'new_failed']) {
      expect(readme).toContain(renderMessage(key, { label: 'Agent 1' }))
    }
  })

  test('the README quotes the /continue notices as the daemon sends them', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const vars = { label: 'Agent 1', when: '2 hours ago', path: '/home/me/code/app' }
    for (const key of ['continue_done', 'continue_none', 'continue_failed']) {
      // renderMessage gives back the key of a message that does not exist.
      expect(MESSAGES[key]).toBeDefined()
      expect(readme).toContain(renderMessage(key, vars))
    }
  })

  describe('the pin wording for /continue', () => {
    const wording = 'the next message picks up a conversation chosen with /continue'

    test('doctor.md has it in the pin row', () => {
      const row = readFileSync(join(COMMANDS_DIR, 'doctor.md'), 'utf8').split('\n').find(line => line.startsWith('| `pin` |'))
      expect(row).toContain(wording)
    })

    test('doctor.sh prints it', () => {
      const script = readFileSync(join(PLUGIN_ROOT, 'scripts', 'doctor.sh'), 'utf8')
      expect(script).toContain(`report PASS pin "\${bot}: ${wording}"`)
    })
  })

  describe('reply context', () => {
    const shared = [
      'in reply to: ', 'replied-to attachments: ', 'use download_attachment with', 'replied-to message:',
      '=== END OF REPLIED-TO MESSAGE ===', '(you, this bot)', '(no text)',
      'an earlier message that is no longer available',
    ]
    const missing = (path: string, needles: string[]) => {
      const source = readFileSync(join(PLUGIN_ROOT, path), 'utf8')
      return needles.filter(needle => !source.includes(needle))
    }

    test('the README has a section showing what the bot receives', () => {
      const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
      const section = readme.split(/^## /m).find(s => s.startsWith('Replying to an earlier message'))
      expect(section).toBeDefined()
      const needles = [
        ...shared.filter(needle => needle !== 'an earlier message that is no longer available'),
        'no longer available', '4000', 'asleep or awake', 'reply=lookup-failed',
        '\n> <first line of the message>\n> <second line>\n', '`> (no text)`',
      ]
      expect(needles.filter(needle => !section!.includes(needle))).toEqual([])
    })

    test('the daemon writes those lines', () => {
      expect(missing('src/claude/wake-text.ts', shared)).toEqual([])
    })

    test('the prompt hook prints those lines and logs a failed lookup', () => {
      // The hook builds its "no longer available" sentence from two parts, so each part is pinned.
      const needles = [
        ...shared.filter(needle => needle !== 'an earlier message that is no longer available'),
        'is a reply to an earlier message', ' that is no longer available.', 'reply=lookup-failed',
      ]
      expect(missing('scripts/bot-hook.sh', needles)).toEqual([])
    })
  })

  test('/doctor lists the plugins, conversation and projects checks', () => {
    const doctor = readFileSync(join(COMMANDS_DIR, 'doctor.md'), 'utf8')
    for (const id of ['plugins', 'conversation', 'projects']) expect(doctor).toMatch(new RegExp(`^\\| \`${id}\` \\|`, 'm'))
  })

  test('the README has a section on several projects for one bot', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const section = readme.split(/^## /m).find(s => s.startsWith('One bot, several projects'))
    expect(section).toBeDefined()
    for (const needle of ['projects', '/project', 'default', 'one bot per project']) expect(section).toContain(needle)
  })

  test('the README quotes the /project replies as the daemon sends them', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const base = { label: 'Agent 1', project: 'docs', path: '/home/me/code/docs', current: 'default' }
    const replies = [
      renderMessage('project_switched', { ...base, conversation: 'Your next message continues its conversation there.' }),
      renderMessage('project_switched', { ...base, conversation: 'Your next message starts a new conversation there.' }),
      renderMessage('project_list', { ...base, names: 'default, docs, api' }),
      renderMessage('project_unknown', { ...base, name: 'docz', names: 'default, docs, api' }),
      renderMessage('project_none', { ...base, path: '/home/me/code/app' }),
      renderMessage('project_failed', { ...base, reason: 'its folder does not exist' }),
    ]
    expect(replies.filter(reply => !readme.includes(reply))).toEqual([])
  })

  test('the README quotes the project_removed reply as the daemon sends it', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    expect(readme).toContain(renderMessage('project_removed', { label: 'Agent 1', project: 'docs' }))
  })

  test('the README quotes the project_missing reply as the daemon sends it', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const reply = renderMessage('project_missing', { label: 'Agent 1', project: 'docs', path: '/home/me/code/docs' })
    expect(readme).toContain(reply)
  })

  test('/configure and /bots never read the plugins file', () => {
    for (const name of ['configure.md', 'bots.md']) {
      expect(readFileSync(join(COMMANDS_DIR, name), 'utf8')).not.toContain('installed_plugins.json')
    }
  })

  // 2.3. The docs half of each pin passes on its own; the half that reads the code is separate.
  describe('notes and other sessions', () => {
    const read = (path: string) => readFileSync(join(PLUGIN_ROOT, path), 'utf8')
    const readme = () => read('../../README.md')
    const section = (title: string) => readme().split(/^## /m).find(s => s.startsWith(title)) ?? ''
    const missing = (text: string, needles: string[]) => needles.filter(needle => !text.includes(needle))
    const row = (path: string, id: string) => read(path).split('\n').find(line => line.startsWith(`| \`${id}\` |`)) ?? ''

    const vars = { label: 'Agent 1', what: 'a follow-up it set', name: '1796300000000-0a1b2c3d.json.failed', n: '2' }
    const notices = ['note_wake', 'note_wake_lost', 'note_given_up', 'notes_held', 'notes_list', 'notes_none', 'notes_cleared']
    const noteOutput = ['is due now.', '(local time), in ', 'Cancel one with:', 'No notes pending for', 'its own follow-up', 'this computer']
    const instructions = [
      "If the user sends '/notes'", "If the user sends '/notes clear'", '--from-bot', '--origin',
      'you cannot approve anything for them', 'at most 3 at a time',
    ]
    const doctorLines = {
      notes: ['no notes pending', 'pending, next due', 'are not valid notes', 'were set aside after failed wakes'],
      sessions: ['messages from your other sessions are delivered', 'messages from other sessions are refused', 'waits in a dialog nobody sees'],
    }

    test('the README has a section on notes and follow-ups', () => {
      expect(missing(section('Notes and follow-ups'), [
        'note agent-1 now', 'note agent-1 +2h', 'note agent-1 15:00', '--origin', 'cron', 'launchd', '`--list`', '`--cancel',
        '20 pending', '30 days', '6 wakes', '(local time), in ', 'less than two minutes ago', '24', '2000', '`/notes`', '`/notes clear`', 'idle for a minute', 'same conversation',
        'follow-up', 'never your approval', 'finished a turn cleanly', 'at least once',
      ])).toEqual([])
      expect(section('Notes and follow-ups')).not.toContain('session that got it is ready')
    })

    test('the README has a section on working with your other sessions', () => {
      const text = section('Working with your other sessions')
      expect(missing(text, [
        '`bot-agent-1`', '`session_messages`', '`"accept"`', '`"refuse"`', 'dialog', 'hidden screen', 'expires',
        "another session's, not as yours", 'cannot approve',
      ])).toEqual([])
    })

    test('the README lists /tell and links both new sections', () => {
      expect(readme()).toContain('/discord-sentinel:tell <bot> <text>')
      expect(missing(readme(), ['](#notes-and-follow-ups)', '](#working-with-your-other-sessions)'])).toEqual([])
    })

    test('/tell runs the deployed note with the text on standard input', () => {
      const tell = read('commands/tell.md')
      expect(missing(tell, ['SENTINEL_DIR', '.claude/discord-sentinel', '"$D/note"', 'now', '--origin', ' - < ', '/update'])).toEqual([])
      expect(tell).not.toContain('CLAUDE_PLUGIN_ROOT')
      expect(tell).not.toContain('<<')
    })

    test('doctor.md has the notes and sessions rows', () => {
      for (const [id, needles] of Object.entries(doctorLines)) {
        expect(missing(row('commands/doctor.md', id), needles)).toEqual([])
      }
    })

    test('/bots and /configure cover notes and session_messages', () => {
      expect(missing(read('commands/bots.md'), ['`notes` line', 'no notes pending', 'pending, next due'])).toEqual([])
      expect(missing(read('commands/configure.md'), ['session_messages', '`accept`', '`refuse`', '`sessions`'])).toEqual([])
    })

    test('the changelog entry names what is new', () => {
      const entry = read('../../CHANGELOG.md').split('## [2.2.0]')[0]
      expect(missing(entry, [
        '## [2.3.0]', '### Added', '`note`', 'follow-up', '`/notes`', '`bot-<name>`', '`session_messages`',
        "next session", 'nothing in `bots.json`',
      ])).toEqual([])
    })

    // 2.3: passes once the daemon/scripts lane is merged
    test('the README quotes the note notices as the daemon sends them', () => {
      for (const key of notices) {
        // renderMessage gives back the key of a message that does not exist.
        expect(MESSAGES[key]).toBeDefined()
        expect(readme()).toContain(renderMessage(key, vars))
      }
    })

    // 2.3: passes once the daemon/scripts lane is merged
    test('the daemon has what the docs describe', () => {
      const daemon = ['commands', 'claude/settings', 'claude/launch', 'notes'].map(name => read(`src/${name}.ts`)).join('')
      expect(missing(daemon, [
        "'/notes': 'notes'", 'session_messages', 'crossSessionInbound', '--name', 'its own follow-up', 'this computer',
      ])).toEqual([])
    })

    // 2.3: passes once the daemon/scripts lane is merged
    test('note.sh prints what the docs quote', () => {
      expect(missing(read('scripts/note.sh'), [...noteOutput, '--list', '--cancel', '--from-bot', '--origin'])).toEqual([])
    })

    // 2.3: passes once the daemon/scripts lane is merged
    test('note is deployed with the runtime files', () => {
      expect(read('sentinel/runtime-files.txt').split('\n')).toContain('scripts/note.sh\tnote\t755')
    })

    // 2.3: passes once the daemon/scripts lane is merged
    test('the session instructions say what the docs say', () => {
      expect(missing(read('scripts/bot-hook.sh'), instructions)).toEqual([])
    })

    // 2.3: passes once the daemon/scripts lane is merged
    test('doctor.sh prints the notes and sessions lines', () => {
      const script = read('scripts/doctor.sh')
      for (const [id, needles] of Object.entries(doctorLines)) {
        expect(script).toMatch(new RegExp(`report (PASS|WARN) ${id} "`))
        expect(missing(script, needles)).toEqual([])
      }
    })
  })

  // The bundler turns every top-level const into a var, so in the built daemon a module that reads
  // another module's constant too early gets undefined and goes on. Unbundled, the same read throws.
  test('the source modules load without the bundler', () => {
    const r = Bun.spawnSync([process.execPath, '-e', `await import(${JSON.stringify(join(PLUGIN_ROOT, 'src', 'sentinel.ts'))})`], {
      env: { ...process.env, SENTINEL_DIR: mkdtempSync(join(tmpdir(), 'sentinel-load-')) },
    })
    expect(r.stderr.toString()).toBe('')
    expect(r.exitCode).toBe(0)
  })

  test('plugin.json and package.json carry the same version', () => {
    const plugin = readJson(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'))
    const pkg = readJson(join(PLUGIN_ROOT, 'package.json'))
    expect(plugin.version).toBe(pkg.version)
  })

  test('marketplace.json lists the plugin from its directory', () => {
    const marketplace = readJson(join(REPO_ROOT, '.claude-plugin', 'marketplace.json'))
    const entry = marketplace.plugins.find((p: { name: string }) => p.name === 'discord-sentinel')
    expect(entry?.source).toBe('./plugins/discord-sentinel')
  })
})
