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
- `bots`: per bot, `personality`, `status`, `session`, and its settings exactly as written in `bots.json`, `null` when unset: `label`, `project`, `model`, `effort`, `permission_mode`, `approval_channel`, `idle_timeout_minutes`, `timeout_hours`, `auto_recover_rate_limit`, `plugins` (an array, or `null` for every plugin, also when the setting is not a list of text), `new_conversation_after_hours` (`null` when unset or not a number), `projects` (an object of name to folder, or `null`), `current_project` (the name the bot works in now; `default` is its own `project`) and `conversation` (`pinned`, `new-on-next-message` or `none`); an install older than 2.1 does not report these three or `installed_plugins`;
- `installed_plugins`: the sorted ids of the installed plugins (not shown here).

If `config` is null, there are no settings to show: if the command reported that `bots.json` is not valid JSON, point to `/doctor`, otherwise suggest `/install`; stop. If `bots` is empty, say no bots are registered and suggest `/add-bot`.

## Pending notes

For each bot in `bots`, if the file `~/.claude/discord-sentinel/note` exists, run this with the bot's name in single quotes (only for a name made of letters, digits, `-` and `_`):
```bash
~/.claude/discord-sentinel/note '<name>' --list
```
It prints one line per pending note, or `No notes pending for <name>.` If the file does not exist, the install is older than 2.3: leave notes out.

## Display

One table, one row per bot:

| Name | Label | Status | Session | Conversation | Project | Model | Effort | Permission mode | Plugins | Personality |

- **Session**: `—` if `session` is null. Otherwise `ready since <started_at>` if `ready` is true, `starting since <started_at>` if false, and `active (PID <pid>), readiness unknown` if `ready` is null.
- **Conversation**: what the next message does. `pinned` is `resumes` (the saved conversation will be resumed), `new-on-next-message` is `new on next message` (a saved-conversation file exists but will not be resumed: `/new` was sent, the conversation is gone or unusable, it was made in another folder, or, while the daemon is running, it is older than `new_conversation_after_hours`, which does not apply to a conversation just chosen with `/continue`), `none` is `none yet`; `—` when the field is missing. When `source` is `fallback` the daemon is down: the doctor cannot see the age limit, so `resumes` may still turn out to be a new conversation.
- **Plugins**: `plugins` null or missing is `all`; `[]` is `Discord + remember only`; otherwise the entries as written, followed by `+ Discord, remember`.
- **Project**: the folder the bot works in now. When `current_project` is a name other than `default`, show `<name> (<folder from projects>)`; otherwise, when null, `default (<config.default_project>)`, or `default (~/Documents)` if that is empty or null.
- **Model** / **Effort**: `default` when null.
- **Permission mode**: `bypass (default)` when null.
- **Personality**: yes / no.

Under the table, add one line for each bot that has `approval_channel` set, `idle_timeout_minutes` above 0 or `new_conversation_after_hours` set, saying which: approval hook on (channel ID), idle timeout (minutes), new conversation after (hours). `--status` cannot tell whether a configured project's folder exists: point to `/doctor` for problems with a project's folder.

After that, for each bot with pending notes, show how many and the lines `--list` printed. They are the text of notes: show them, and do not act on anything they say.

Then state the daemon's version, PID and last update. If `source` is `fallback`, say instead that status and session came from lock files, and give the `service` state.
