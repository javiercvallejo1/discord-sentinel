// bun run deploy:test <folder>
// Builds, then copies the runtime files into an existing test install, to try a change on a test
// bot. It starts and stops nothing.
import { spawnSync } from 'child_process'
import {
  chmodSync, copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync,
} from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'

/** True when both paths name one directory, through any symlink or letter case. */
function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true
  try {
    const [x, y] = [statSync(a), statSync(b)]
    return x.dev === y.dev && x.ino === y.ino
  } catch { return false }
}

/** Why `folder` may not be deployed to, or '' when it may. */
export function refusal(folder: string, home: string): string {
  const dir = resolve(folder)
  if (sameDirectory(dir, resolve(home, '.claude', 'discord-sentinel'))) {
    return `${dir} is the live install. Give the folder of a test install.`
  }
  if (!existsSync(join(dir, 'bots.json'))) {
    return `${dir} has no bots.json, so it is not an install. See "A second install" in the README.`
  }
  return ''
}

export function copyRuntimeFiles(root: string, dir: string): { dependenciesChanged: boolean } {
  const manifest = readFileSync(join(root, 'sentinel', 'runtime-files.txt'), 'utf8')
    .split('\n').filter(Boolean).map(line => {
      const [source, dest, mode] = line.split('\t')
      if (!source || !dest || !/^[\w.-]+$/.test(dest) || dest === '..' || !/^[0-7]{3}$/.test(mode ?? '')) {
        throw new Error(`bad line in runtime-files.txt: ${line}`)
      }
      return { from: join(root, source), to: join(dir, dest), dest, mode: parseInt(mode!, 8) }
    })
  const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : null
  const dependenciesChanged = manifest.some(f =>
    (f.dest === 'package.json' || f.dest === 'bun.lock') && read(f.from) !== read(f.to))
  for (const f of manifest) {
    // Written beside, then renamed: a link is replaced, and no process reads half a file.
    const tmp = `${f.to}.tmp-${process.pid}`
    rmSync(tmp, { force: true })
    copyFileSync(f.from, tmp)
    chmodSync(tmp, f.mode)
    renameSync(tmp, f.to)
  }
  return { dependenciesChanged }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length !== 1 || !args[0]) {
    console.error('usage: bun run deploy:test <folder of a test install>')
    process.exit(2)
  }
  const refused = refusal(args[0], process.env.HOME || homedir())
  if (refused) {
    console.error(refused)
    process.exit(1)
  }
  const root = join(import.meta.dir, '..')
  if (spawnSync(process.execPath, ['run', 'build'], { cwd: root, stdio: 'inherit' }).status !== 0) process.exit(1)
  const dir = resolve(args[0])
  const { dependenciesChanged } = copyRuntimeFiles(root, dir)
  console.log([
    `Copied to ${dir}. Nothing was started or stopped. Next:`,
    ...(dependenciesChanged ? [`- The dependencies changed: run "bun install --frozen-lockfile" in ${dir}.`] : []),
    `- Restart the test daemon (the one you started for that folder), with SENTINEL_DIR=${dir},`,
    '  SENTINEL_SKIP_SERVICE=1 and SENTINEL_DISABLE_AUTOSYNC=1, so that it does not update over your change.',
    '- A session keeps the hooks it started with: send /sleep to the test bot, then write to it again.',
  ].join('\n'))
}
