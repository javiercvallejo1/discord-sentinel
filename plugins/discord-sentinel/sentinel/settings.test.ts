// Bot settings, plugins, wake files and what the daemon expects of bot-hook.sh.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildBotSettings,
  buildWakeFile,
  FAILURE_TYPES,
  validPlugins,
  readInstalledPluginIds,
  readSessionPin,
  resolvePlugins,
  ALWAYS_KEPT_PLUGIN_IDS,
  runDirFor,
  WAKE_PROMPT,
} from './sentinel.ts'
import { UUID, hasJq } from './test-helpers.ts'

describe('buildBotSettings', () => {
  const commands = (entries: unknown[]) => (entries as any[]).flatMap(e => e.hooks.map((h: any) => h.command))

  test('wires the session hooks to the deployed hook script, shell-quoted', () => {
    const s = buildBotSettings({ sentinelDir: "/home/o'brien/s", botName: 'agent-1', approval: false })
    expect(Object.keys(s.hooks)).toEqual(['SessionStart', 'Stop', 'StopFailure', 'UserPromptSubmit'])
    expect(JSON.stringify(s)).toContain(`'/home/o'\\\\''brien/s/bot-hook.sh' session-start 'agent-1'`)
    expect((s.hooks.StopFailure as any[]).map(e => e.matcher)).toEqual([...FAILURE_TYPES])
  })

  test('matches the contract shape', () => {
    const hook = (command: string) => [{ type: 'command', command }]
    const failure = (type: string) => ({ matcher: type, hooks: hook(`'/s/bot-hook.sh' stop-failure 'agent-1' ${type}`) })
    expect(buildBotSettings({ sentinelDir: '/s', botName: 'agent-1', approval: true })).toEqual({
      permissions: { allow: ["Bash(touch '/s/run/agent-1/sleep')", "Bash(touch '/s/run/agent-1/new')", "Bash(touch '/s/run/agent-1/continue')", "Bash('/s/note' 'agent-1' *)"] },
      hooks: {
        SessionStart: [{ matcher: '', hooks: hook("'/s/bot-hook.sh' session-start 'agent-1'") }],
        Stop: [{ hooks: hook("'/s/bot-hook.sh' stop 'agent-1'") }],
        StopFailure: ['rate_limit', 'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error',
          'invalid_request', 'model_not_found', 'server_error', 'max_output_tokens', 'cloud_credential_error', 'unknown'].map(failure),
        // Every message the channel delivers: the hook adds what a reply replies to.
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: "'/s/bot-hook.sh' prompt 'agent-1'", timeout: 15 }] }],
        // Explicit: a hook that Claude Code cancels does not block the tool.
        PreToolUse: [{ matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: "'/s/discord-approve.sh'", timeout: 300 }] }],
      },
    })
  })

  describe('plugins', () => {
    const installed = [
      'discord@claude-plugins-official', 'remember@claude-plugins-official', 'remember@other-market',
      'databricks@market', 'superpowers@claude-plugins-official',
    ]
    const settings = (plugins: string[] | null | undefined, ids: string[] | null = installed) =>
      buildBotSettings({ sentinelDir: '/s', botName: 'a', approval: false, plugins, installedPlugins: ids })

    test('writes no enabledPlugins unless the bot restricts them', () => {
      expect(settings(undefined)).not.toHaveProperty('enabledPlugins')
      expect(settings(null)).not.toHaveProperty('enabledPlugins')
    })

    test('keeps Discord and remember for an empty list, and never writes true', () => {
      const { enabledPlugins } = settings([]) as any
      expect(enabledPlugins).toEqual({
        'remember@other-market': false, 'databricks@market': false, 'superpowers@claude-plugins-official': false,
      })
      expect(enabledPlugins).not.toHaveProperty('remember@claude-plugins-official')
      expect(Object.values(enabledPlugins).every(v => v === false)).toBe(true)
    })

    test('keeps a plugin by full id, and by bare name in every marketplace', () => {
      expect((settings(['databricks@market']) as any).enabledPlugins).not.toHaveProperty('databricks@market')
      expect((settings(['remember']) as any).enabledPlugins).toEqual({
        'databricks@market': false, 'superpowers@claude-plugins-official': false,
      })
      // remember@claude-plugins-official is always kept; the other marketplace's remember only when named.
      expect((settings(['remember@other-market']) as any).enabledPlugins).not.toHaveProperty('remember@claude-plugins-official')
      expect((settings(['remember@other-market']) as any).enabledPlugins).not.toHaveProperty('remember@other-market')
      expect((settings(['databricks']) as any).enabledPlugins).toHaveProperty('remember@other-market')
    })

    test('keeps Discord and remember even when no entry names them or they are not installed', () => {
      expect((settings([], ['remember@m']) as any).enabledPlugins).toEqual({ 'remember@m': false })
      expect((settings([], ['remember@claude-plugins-official', 'x@y']) as any).enabledPlugins).toEqual({ 'x@y': false })
    })

    test('ignores an entry that matches nothing', () => {
      expect((settings(['nothing', 'nothing@market']) as any).enabledPlugins).toEqual(
        (settings([]) as any).enabledPlugins)
    })

    test('writes no enabledPlugins when the installed list is unknown', () => {
      expect(settings([], null)).not.toHaveProperty('enabledPlugins')
    })
  })

  test('adds the approval hook only when the bot has approval enabled', () => {
    const off = buildBotSettings({ sentinelDir: '/s', botName: 'a', approval: false })
    expect(commands(Object.values(off.hooks).flat()).join()).not.toContain('discord-approve')
    expect(Object.keys(buildBotSettings({ sentinelDir: '/s', botName: 'a', approval: true }).hooks)).toContain('PreToolUse')
  })
})

describe('resolvePlugins', () => {
  const installed = ['discord@claude-plugins-official', 'remember@a', 'remember@b', 'tools@a']

  test('says what is kept, what to disable and which entries match nothing', () => {
    expect(resolvePlugins(['remember@b', 'tools', 'ghost', 'ghost@a'], installed)).toEqual({
      disabled: ['remember@a'], unmatched: ['ghost', 'ghost@a'],
    })
  })

  test('ignores entries that are not text', () => {
    expect(resolvePlugins(['tools', 7, null, {}] as any, installed).disabled).toEqual(['remember@a', 'remember@b'])
  })

  // Two plugins are always kept, by exact id: Discord (the channel) and remember (memory).
  describe('the plugins that are always kept', () => {
    const ids = ['discord@claude-plugins-official', 'remember@claude-plugins-official', 'x@y']

    test('an empty list disables only the others', () => {
      expect(resolvePlugins([], ids)).toEqual({ disabled: ['x@y'], unmatched: [] })
    })

    test('no list entry can disable them, and naming them is not "unmatched"', () => {
      expect(resolvePlugins(['x'], ids).disabled).toEqual([])
      expect(resolvePlugins(['ghost'], ids)).toEqual({ disabled: ['x@y'], unmatched: ['ghost'] })
    })

    test('remember from another marketplace is not one of them: disabled under [], kept when named', () => {
      const other = [...ids, 'remember@other-marketplace']
      expect(resolvePlugins([], other).disabled).toEqual(['x@y', 'remember@other-marketplace'])
      expect(resolvePlugins(['remember'], other).disabled).toEqual(['x@y'])
      expect(resolvePlugins(['remember@other-marketplace'], other).disabled).toEqual(['x@y'])
    })

    test('the ids are exact: a look-alike is not kept', () => {
      const lookalikes = ['remember@claude-plugins-official2', 'xremember@claude-plugins-official', 'Discord@claude-plugins-official']
      expect(resolvePlugins([], lookalikes).disabled).toEqual(lookalikes)
    })

    test('the constant holds exactly those two ids', () => {
      expect([...ALWAYS_KEPT_PLUGIN_IDS].sort()).toEqual(['discord@claude-plugins-official', 'remember@claude-plugins-official'])
    })
  })
})

describe('validPlugins', () => {
  test('is the list when every entry is text, and null for anything else', () => {
    expect(validPlugins(['a', 'b@m'])).toEqual(['a', 'b@m'])
    expect(validPlugins([])).toEqual([])
    for (const bad of [undefined, null, 'a', 7, {}, ['a', 7], [null], [['a']]]) expect(validPlugins(bad)).toBeNull()
  })
})

describe('readInstalledPluginIds', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-installed-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const write = (text: string) => { writeFileSync(join(dir, 'p.json'), text); return join(dir, 'p.json') }

  test('lists the ids of the plugins object, sorted', () => {
    expect(readInstalledPluginIds(write('{"version":2,"plugins":{"b@m":[{}],"a@m":[{}],"c@m":[]}}'))).toEqual(['a@m', 'b@m', 'c@m'])
  })

  test('is null for a file that is missing, unreadable or not what it should be', () => {
    expect(readInstalledPluginIds(join(dir, 'missing.json'))).toBeNull()
    for (const text of ['', 'not json', 'null', '{}', '{"plugins":[]}', '{"plugins":"x"}']) {
      expect(readInstalledPluginIds(write(text))).toBeNull()
    }
  })

  test('is empty for a file with no plugins', () => {
    expect(readInstalledPluginIds(write('{"plugins":{}}'))).toEqual([])
  })
})

describe('bot-hook.sh contract', () => {
  let root: string
  let dir: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sentinel-hook-'))
    dir = join(root, "o'brien s")  // needs quoting
    mkdirSync(dir)
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), join(dir, 'bot-hook.sh'))
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  // Runs the generated SessionStart command exactly as written, through a shell.
  const sessionStart = (input: object) => {
    const settings = buildBotSettings({ sentinelDir: dir, botName: 'test-hook', approval: false })
    const command = (settings.hooks.SessionStart as any[])[0].hooks[0].command
    return { settings, output: spawnSync('bash', ['-c', command], { input: JSON.stringify(input) }).stdout.toString() }
  }

  // The one rule that is a prefix, not a whole command: the bot's own notes.
  const noteRule = (sentinelDir: string) => `Bash('${join(sentinelDir, 'note').replaceAll("'", "'\\''")}' 'test-hook' *)`

  // The run directory has a space and an apostrophe in it: both lines must quote it alike.
  test('the allowed commands are the ones the hook tells the model to run for /sleep, /new and /continue', () => {
    const { settings, output } = sessionStart({ source: 'startup' })
    const told = [...output.matchAll(/then run exactly: (.*)$/gm)].map(match => match[1])
    expect(told).toEqual(['sleep', 'new', 'continue'].map(name =>
      `touch '${join(dir, 'run', 'test-hook', name).replaceAll("'", "'\\''")}'`))
    expect(settings.permissions.allow).toEqual([...told.map(command => `Bash(${command})`), noteRule(dir)])
  })

  // The note rule is a prefix, so it holds only if every note command the hook
  // prints begins with it, character for character, in a path that needs quoting.
  test('every note command the hook prints begins with what the note rule allows', () => {
    const { settings, output } = sessionStart({ source: 'startup' })
    const quotedNote = `'${join(dir, 'note').replaceAll("'", "'\\''")}'`
    const prefix = `${quotedNote} 'test-hook' `
    expect(settings.permissions.allow).toContain(`Bash(${prefix}*)`)
    // A follow-up, a repeating one, the list, the cancel, and the answer another session is asked to leave.
    expect(output.split(quotedNote).length - 1).toBe(5)
    expect(output.split(prefix).length - 1).toBe(5)
    for (const rest of ["'<when>' --from-bot '<what to do then>'", "'<HH:MM>' --from-bot --every day '<what to do then>'", '--list', '--cancel all', "now --origin '<its session name>' '<its answer>'"]) {
      expect(output).toContain(prefix + rest)
    }
  })

  // The daemon writes projects.txt; the hook prints a switch command for each name in it; the
  // settings allow exactly those commands, character for character.
  test('the allowed switch commands are the ones the hook tells the model to run, for every name listed', () => {
    const names = ['default', 'work', 'side-project_2']
    const runDir = join(dir, 'run', 'test-hook')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'projects.txt'), names.join('\n') + '\n')
    const settings = buildBotSettings({ sentinelDir: dir, botName: 'test-hook', approval: false, projectNames: names })
    const command = (settings.hooks.SessionStart as any[])[0].hooks[0].command
    const output = spawnSync('bash', ['-c', command], { input: JSON.stringify({ source: 'startup' }) }).stdout.toString()
    const told = [...output.matchAll(/then run exactly: (.*)$/gm)].map(match => match[1])
    const switches = told.filter(c => c.includes('/switch/'))
    expect(switches).toEqual(names.map(n => `touch '${join(runDir, 'switch', n).replaceAll("'", "'\\''")}'`))
    expect(settings.permissions.allow).toEqual([...told.map(c => `Bash(${c})`), noteRule(dir)])
  })

  test('a bot with no projects is told no switch command and allowed none', () => {
    const runDir = join(dir, 'run', 'test-hook')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'projects.txt'), 'default\n')
    const settings = buildBotSettings({ sentinelDir: dir, botName: 'test-hook', approval: false, projectNames: [] })
    const command = (settings.hooks.SessionStart as any[])[0].hooks[0].command
    const output = spawnSync('bash', ['-c', command], { input: JSON.stringify({ source: 'startup' }) }).stdout.toString()
    expect(output).not.toContain('/switch/')
    expect(settings.permissions.allow.filter(a => a.includes('/switch/'))).toEqual([])
  })

  test.skipIf(!hasJq)('the session.json the hook writes is read back as the pin', () => {
    sessionStart({ session_id: UUID, transcript_path: '/t.jsonl', source: 'startup' })
    const pin = readSessionPin(runDirFor('test-hook', dir))
    expect(pin).toMatchObject({ sessionId: UUID, transcriptPath: '/t.jsonl', source: 'startup' })
    expect(pin!.at).toBeGreaterThan(0)
  })
})

describe('bot-hook.sh wake delivery', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sentinel-wake-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('the generated SessionStart command marks the session ready and prints the DM once', () => {
    copyFileSync(join(import.meta.dir, '..', 'scripts', 'bot-hook.sh'), join(dir, 'bot-hook.sh'))
    const run = runDirFor('test-hook', dir)
    mkdirSync(run, { recursive: true })
    const marker = join(dir, 'marker')
    const file = buildWakeFile({
      chatId: '1', messageId: '2', author: 'owner', attachmentCount: 0,
      content: 'run `$(touch ' + marker + ')` "now" \'please\' %s \\n $HOME\n\n',
    })
    writeFileSync(join(run, 'wake.txt'), file)
    const settings = buildBotSettings({ sentinelDir: dir, botName: 'test-hook', approval: false })
    const command = (settings.hooks.SessionStart as any[])[0].hooks[0].command
    const start = () => spawnSync('bash', ['-c', command], { input: '{"source":"startup"}' }).stdout.toString()

    expect(start()).toContain(`=== WAKE MESSAGE ===\n${file}\n=== END WAKE MESSAGE ===\n`)
    expect(existsSync(join(run, 'wake.txt'))).toBe(false)
    expect(existsSync(join(run, 'ready'))).toBe(true)
    expect(existsSync(marker)).toBe(false)
    expect(start()).not.toContain('=== WAKE MESSAGE ===\n')
  })
})

// ── Wake message ──────────────────────────────────────────────────────────────
describe('buildWakeFile', () => {
  const message = { chatId: '111', messageId: '222', author: 'owner', content: 'hello\nthere $HOME', attachmentCount: 0 }
  const expected = (attachments: string) =>
    'chat_id: 111\nmessage_id: 222\nfrom: owner\n' +
    `attachments: ${attachments}\n` +
    'message:\nhello\nthere $HOME'  // no trailing newline

  test('is the contract block, with the message verbatim', () => {
    expect(buildWakeFile(message)).toBe(expected('0'))
  })

  test('says how to fetch attachments when there are some', () => {
    expect(buildWakeFile({ ...message, attachmentCount: 2 })).toBe(expected('2 (use download_attachment with the ids above)'))
  })
})

describe('WAKE_PROMPT', () => {
  test('is the contract text, with no apostrophe to quote', () => {
    expect(WAKE_PROMPT).toBe('[discord-sentinel] A Discord DM woke you. It arrived before this session connected, so it will not come through the channel again. Its details are in your context between the "=== WAKE MESSAGE ===" markers. Handle it now and answer with the Discord reply tool, then call fetch_messages once for that chat_id to catch anything sent while you were starting.')
    expect(WAKE_PROMPT).not.toContain("'")
  })
})
