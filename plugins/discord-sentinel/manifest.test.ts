import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const PLUGIN_ROOT = import.meta.dir
const REPO_ROOT = join(PLUGIN_ROOT, '..', '..')
const COMMANDS_DIR = join(PLUGIN_ROOT, 'commands')

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

function frontmatter(markdown: string): string {
  return markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
}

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
      'plugins', 'new_conversation_after_hours',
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
    expect(['/sleep', '/new'].filter(command => !section!.includes(`\`${command}`))).toEqual([])
  })

  test('the README has a section on limiting a bot\'s plugins', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const section = readme.split(/^## /m).find(s => s.startsWith('Limiting a bot\'s plugins'))
    expect(section).toBeDefined()
    for (const needle of ['remember', 'Discord', '[]']) expect(section).toContain(needle)
  })

  test('/configure offers the plugins and the conversation setting, from doctor --status', () => {
    const configure = readFileSync(join(COMMANDS_DIR, 'configure.md'), 'utf8')
    for (const needle of ['plugins', 'new_conversation_after_hours', 'installed_plugins']) {
      expect(configure).toContain(needle)
    }
  })

  test('/bots shows the conversation state and the kept plugins', () => {
    const bots = readFileSync(join(COMMANDS_DIR, 'bots.md'), 'utf8')
    for (const needle of ['conversation', 'plugins']) expect(bots).toContain(needle)
  })

  // The plugin list comes from `doctor --status`; only /update reads that file, for installPath.
  // The replies are quoted from the daemon, so that a change there shows up here.
  test('the README quotes the /new and /sleep replies as the daemon sends them', async () => {
    const { renderMessage } = await import('./sentinel/sentinel.ts')
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    for (const key of ['new_done', 'already_idle', 'new_failed']) {
      expect(readme).toContain(renderMessage(key, { label: 'Agent 1' }))
    }
  })

  test('/doctor lists the plugins check', () => {
    expect(readFileSync(join(COMMANDS_DIR, 'doctor.md'), 'utf8')).toMatch(/^\| `plugins` \|/m)
  })

  test('/configure and /bots never read the plugins file', () => {
    for (const name of ['configure.md', 'bots.md']) {
      expect(readFileSync(join(COMMANDS_DIR, name), 'utf8')).not.toContain('installed_plugins.json')
    }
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
