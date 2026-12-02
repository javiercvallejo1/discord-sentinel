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
- `source`: where `status` and `session` come from: `daemon` (the running daemon) or `fallback` (the daemon's status is missing or more than two minutes old, so they come from lock files);
- `service`: `running`, `stopped` or `unknown`;
- `daemon`: `version`, `pid`, `started_at`, `updated_at` (UTC), or `null` in a fallback;
- `config`: `owner_id`, `default_project`;
- `bots`: per bot, `personality`, `status`, `session`, and its settings exactly as written in `bots.json`, `null` when unset: `label`, `project`, `model`, `effort`, `permission_mode`, `approval_channel`, `idle_timeout_minutes`, `timeout_hours`, `auto_recover_rate_limit`, `plugins` (an array, or `null` for every plugin), `new_conversation_after_hours` and `conversation` (`pinned`, `new-on-next-message` or `none`); an install older than 2.1 does not report these three or `installed_plugins`;
- `installed_plugins`: the sorted ids of the installed plugins (not shown here).

If `config` is null, there are no settings to show: if the command reported that `bots.json` is not valid JSON, point to `/doctor`, otherwise suggest `/install`; stop. If `bots` is empty, say no bots are registered and suggest `/add-bot`.

## Display

One table, one row per bot:

| Name | Label | Status | Session | Conversation | Project | Model | Effort | Permission mode | Plugins | Personality |

- **Session**: `—` if `session` is null. Otherwise `ready since <started_at>` if `ready` is true, `starting since <started_at>` if false, and `active (PID <pid>), readiness unknown` if `ready` is null.
- **Conversation**: `pinned` is `saved` (a conversation is saved; the next wake resumes it unless it has expired or belongs to another folder), `new-on-next-message` is `new on next message`, `none` is `none yet`; `—` when the field is missing.
- **Plugins**: `plugins` null or missing is `all`; `[]` is `Discord only`; otherwise the entries as written, followed by `+ Discord`.
- **Project**: when null, `default (<config.default_project>)`, or `default (~/Documents)` if that is empty or null.
- **Model** / **Effort**: `default` when null.
- **Permission mode**: `bypass (default)` when null.
- **Personality**: yes / no.

Under the table, add one line for each bot that has `approval_channel` set, `idle_timeout_minutes` above 0 or `new_conversation_after_hours` set, saying which: approval hook on (channel ID), idle timeout (minutes), new conversation after (hours).

Then state the daemon's version, PID and last update. If `source` is `fallback`, say instead that status and session came from lock files, and give the `service` state.
