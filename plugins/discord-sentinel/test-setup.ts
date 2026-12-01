/**
 * Loaded by `bun test` (see bunfig.toml) before any test module. sentinel.ts
 * creates directories under SENTINEL_DIR as soon as it is imported, and
 * without the variable that is the live install.
 */
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

if (!process.env.SENTINEL_DIR) {
  process.env.SENTINEL_DIR = mkdtempSync(join(tmpdir(), 'sentinel-test-'))
}
