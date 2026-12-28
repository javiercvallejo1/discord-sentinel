// What an asleep bot shows as its activity on Discord.

import { ActivityType } from 'discord.js'
import { resolveProject } from './projects.ts'
import type { BotConfig, BotState } from './state.ts'

/** The idle presence: the folder name of the default project, the name of a named one. Read when applied, so a switch shows. */
export function idleActivityFor(botName: string, config: BotConfig): string {
  const where = resolveProject(botName, config)
  const label = where.taken ? `session "${where.taken.name}"` : where.named ? where.name : where.folder.split('/').filter(Boolean).pop() || where.folder
  return `Idle — ${label} — DM to start`
}

/** After a switch while idle, the presence follows. */
export function refreshIdlePresence(botName: string, state: BotState) {
  if (state.status !== 'idle') return
  try {
    state.client?.user?.setPresence({
      status: 'idle',
      activities: [{ name: idleActivityFor(botName, state.config), type: ActivityType.Watching }],
    })
  } catch {}
}
