---
name: bots
description: List all registered bots and their current status
allowed-tools: Bash(~/.claude/discord-sentinel/doctor:*)
---

# List Bots

Show every registered bot with its status, session and settings.

`bots.json` holds the bot tokens. Never open it with Read or `cat`.

## Get the status

Run exactly this, with no wrapper, pipe or extra command:
```bash
~/.claude/discord-sentinel/doctor --status
```

If the shell reports that the file does not exist, the install is older than 2.0 or absent: point to `/update` (or `/install` if the daemon was never installed) and stop.

It prints one JSON object:
- `source`: `daemon` (read from the running daemon) or `fallback` (the daemon's status is missing or more than two minutes old, so this comes from lock files and the configured settings);
- `service`: `running`, `stopped` or `unknown`;
- `daemon`: `version`, `pid`, `started_at`, `updated_at` (UTC), or `null` in a fallback;
- `bots`: per bot, `label`, `status`, `project`, `model`, `effort`, `permission_mode`, `personality`, `session`.

If `bots` is empty, say no bots are registered and suggest `/add-bot`.

## Display

One table, one row per bot:

| Name | Label | Status | Session | Project | Model | Effort | Permission mode | Personality |

- **Session**: `—` if `session` is null. Otherwise `ready since <started_at>` if `ready` is true, `starting since <started_at>` if false, and `active (PID <pid>), readiness unknown` if `ready` is null.
- **Project** / **Model** / **Effort** / **Permission mode**: show `default` when null.
- **Personality**: yes / no.

Under the table, state the daemon's version, PID and last update. If `source` is `fallback`, say instead that the data came from lock files and the configured settings, and give the `service` state.
