// tools/deploy-test.ts. The script is run only where it refuses, before it builds: a build here
// would rewrite sentinel/sentinel.ts under the other test processes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { copyRuntimeFiles, refusal } from './deploy-test.ts'

const PLUGIN = join(import.meta.dir, '..')
let tmp: string
let home: string
let live: string
let target: string

const install = (dir: string) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'bots.json'), '{}')
  return dir
}
const cli = (args: string[], cwd = tmp) => {
  const r = Bun.spawnSync([process.execPath, join(PLUGIN, 'tools/deploy-test.ts'), ...args],
    { cwd, env: { PATH: process.env.PATH ?? '', HOME: home } })
  return { code: r.exitCode, stderr: r.stderr.toString() }
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-test-')))
  home = join(tmp, 'home')
  live = install(join(home, '.claude', 'discord-sentinel'))
  target = install(join(tmp, 'second'))
})
afterEach(() => { rmSync(tmp, { recursive: true, force: true }) })

describe('deploy-test refuses', () => {
  test('no folder', () => {
    for (const args of [[], [''], [target, target]]) {
      const r = cli(args)
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain('usage:')
    }
  })

  test('the live folder, however it is written', () => {
    symlinkSync(live, join(tmp, 'link'))
    symlinkSync(home, join(tmp, 'linked-home'))
    for (const spelling of [
      live, `${live}/`, relative(tmp, live), 'link', 'linked-home/.claude/discord-sentinel', `${target}/../home/.claude/discord-sentinel`,
    ]) {
      const r = cli([spelling])
      expect([spelling, r.code !== 0, r.stderr.includes('live install')]).toEqual([spelling, true, true])
    }
    expect(readdirSync(live)).toEqual(['bots.json'])
  })

  test('the live folder when it is itself a symlink', () => {
    rmSync(live, { recursive: true })
    symlinkSync(target, live)
    expect(refusal(target, home)).toContain('live install')
  })

  test('the live folder before anything is installed there', () => {
    rmSync(live, { recursive: true })
    expect(refusal(live, home)).toContain('live install')
  })

  test('a folder without bots.json', () => {
    rmSync(join(target, 'bots.json'))
    for (const folder of [target, join(tmp, 'absent')]) {
      const r = cli([folder])
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain('bots.json')
    }
    expect(existsSync(join(tmp, 'absent'))).toBe(false)
  })

  test('nothing about a test install', () => {
    expect(refusal(target, home)).toBe('')
  })
})

describe('deploy-test copies the runtime files', () => {
  const manifest = readFileSync(join(PLUGIN, 'sentinel/runtime-files.txt'), 'utf8')
    .split('\n').filter(Boolean).map(line => line.split('\t'))

  test('every file of the manifest, with its mode, and nothing else', () => {
    copyRuntimeFiles(PLUGIN, target)
    for (const [source, dest, mode] of manifest) {
      expect(readFileSync(join(target, dest!), 'utf8')).toBe(readFileSync(join(PLUGIN, source!), 'utf8'))
      expect([dest, statSync(join(target, dest!)).mode & 0o777]).toEqual([dest, parseInt(mode!, 8)])
    }
    expect(readdirSync(target).sort()).toEqual([...manifest.map(m => m[1]!), 'bots.json'].sort())
    expect(readFileSync(join(target, 'bots.json'), 'utf8')).toBe('{}')
  })

  test('the mode is set on a file that was there with another', () => {
    writeFileSync(join(target, 'doctor'), 'old')
    chmodSync(join(target, 'doctor'), 0o600)
    copyRuntimeFiles(PLUGIN, target)
    expect(statSync(join(target, 'doctor')).mode & 0o777).toBe(0o755)
  })

  test('a destination that is a link is replaced, not written through', () => {
    writeFileSync(join(live, 'sentinel.ts'), 'live')
    symlinkSync(join(live, 'sentinel.ts'), join(target, 'sentinel.ts'))
    copyRuntimeFiles(PLUGIN, target)
    expect(readFileSync(join(live, 'sentinel.ts'), 'utf8')).toBe('live')
    expect(lstatSync(join(target, 'sentinel.ts')).isFile()).toBe(true)
  })

  test('says whether the dependencies changed', () => {
    expect(copyRuntimeFiles(PLUGIN, target).dependenciesChanged).toBe(true)
    expect(copyRuntimeFiles(PLUGIN, target).dependenciesChanged).toBe(false)
  })

  test('a manifest line that leaves the folder stops the copy before it starts', () => {
    const root = join(tmp, 'plugin')
    mkdirSync(join(root, 'sentinel'), { recursive: true })
    writeFileSync(join(root, 'a'), 'a')
    writeFileSync(join(root, 'sentinel/runtime-files.txt'), 'a\ta\t644\na\t../out\t644\n')
    expect(() => copyRuntimeFiles(root, target)).toThrow('runtime-files.txt')
    expect(readdirSync(target)).toEqual(['bots.json'])
  })
})
