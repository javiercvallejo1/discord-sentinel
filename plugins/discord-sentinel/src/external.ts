// Everything imported from outside src/, through one place: the bundler renames a name that two
// modules import on their own (join as join2). Every module takes these from here.
export {
  ActivityType,
  Client,
  GatewayIntentBits,
  GatewayDispatchEvents,
  Partials,
  ChannelType,
} from 'discord.js'
export {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  unlinkSync,
  watch,
  readdirSync,
  statSync,
  lstatSync,
  utimesSync,
  copyFileSync,
  chmodSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  rmSync,
  renameSync,
  realpathSync,
} from 'fs'
export { execFile, execFileSync } from 'child_process'
export { homedir } from 'os'
export { isAbsolute, join, resolve } from 'path'
