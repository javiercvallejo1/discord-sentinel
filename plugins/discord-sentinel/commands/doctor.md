---
name: doctor
description: Diagnose the sentinel install and explain why a bot is silent
allowed-tools: Bash(~/.claude/discord-sentinel/doctor:*)
argument-hint: "[--online]"
---

# Sentinel Doctor

## Run it

Run exactly this, with no wrapper, pipe or extra command:
```bash
~/.claude/discord-sentinel/doctor
```
If the user passed `--online`, run `~/.claude/discord-sentinel/doctor --online` instead. It also validates each bot token against Discord.

If the shell reports that the file does not exist, this install is older than 2.0 or not set up: say so, point to `/update` (or `/install` if the daemon was never installed), and stop.

Each output line is `PASS|WARN|FAIL <id> — <message>`. Exit status 1 means at least one `FAIL`; that is a result, not a broken command.

## Explain the results

Give a one-line verdict, then every `FAIL` followed by every `WARN`, each with what it means for the user and how to fix it. Summarise the `PASS` lines in one sentence. The line's own message comes first; this is the background:

| id | Checks | Usual fix |
|---|---|---|
| `deps` | bun, jq, screen, curl, claude | Install the missing tool. On Windows `screen` is a stand-in the installer puts in `~/.local/bin`: if it is missing, that folder is not on the PATH, or `/update` |
| `service` | The launchd / systemd service, or the one started from the Startup folder on Windows, is running; on Linux, that its unit leaves bot sessions running across daemon restarts | Stopped: `/sentinel start`, then `/sentinel logs`. Unit warning: `/update`. "Skipped" or "not the one the service manages" is expected for a second install directory |
| `version` | Deployed daemon matches the installed plugin | `/update` |
| `registry` | `bots.json`: valid, mode 0600 (not checked on Windows), bot names, each bot has a token, `permission_mode` known, `_config.owner_id`. An owner that is absent, `null` or `""` is not set: a `WARN` while no bot is registered, a `FAIL` once one is. A number, boolean, array or object is a `FAIL` ("must be a quoted string") with or without bots | `/configure`, or `chmod 600` the file |
| `project` | The bot's project folder exists, and so does every configured project folder that exists (listed as `<bot> (project <name>)`); a missing one is reported once, by `projects`, and skipped here | Create it, or change it with `/configure` |
| `trust` | Claude Code trusts the project folder, and each project folder that exists | Run `claude` in that folder once and accept the prompt |
| `personality` | The bot has a personality file | Nothing required: the next session asks for one. Or write it with `/configure` |
| `lock` | Session lock and `screen` session agree | Follow the line: delete a stale lock only if no session is running; look at a stray session with `screen -r claude-<bot>`, or on Windows in its window |
| `pin` | The saved conversation's transcript exists. After `/new` the line says a new conversation starts on the next message, and after `/continue` it says `the next message picks up a conversation chosen with /continue`; both are healthy | Nothing to repair: the next session starts fresh |
| `plugins` | For each bot with a `plugins` list: how many installed plugins it keeps (Discord and `remember` always count, when installed), and a `WARN` for each entry that matches no installed plugin (matching is exact and case sensitive). Also a `WARN` when `plugins` is not a list of names (the bot is not restricted) or the installed plugins cannot be read (the limit is not applied) | Fix or remove the entry with `/configure` |
| `memory` | Once per run: the `remember` plugin, which gives bots their memory, is installed and turned on. `PASS`: installed and every bot session keeps it. `FAIL`: not installed (fix: `claude plugin install remember@claude-plugins-official`), or installed but turned off in `~/.claude/settings.json` (fix: `claude plugin enable remember@claude-plugins-official`). `WARN`: the installed plugins cannot be read, so it cannot be told. A missing or unreadable settings file counts as not turned off | Run the command in the line, then `/doctor` again |
| `projects` | A bot's `projects`, entry by entry. A `WARN` for each of: `projects` not an object (the setting is ignored), a name that does not fit the rule (lower case letters, digits, `-` and `_`, at most 32), an entry called `default`, a value that is not an absolute path (those entries are ignored), and a folder that does not exist ("switching to it will fail"). Otherwise one passing line counts the projects besides `default` | Fix or remove the entry with `/configure`; create the folder |
| `conversation` | Whether `new_conversation_after_hours` is in effect: the passing line says a saved conversation unused for that many hours starts a new one, or that it never expires. A `WARN` when the setting is present but not a number above 0 (it is ignored) | Set a number above 0, or remove the key, with `/configure` |
| `notes` | One line per bot. `PASS`: `no notes pending`, or `<n> pending, next due <date and time>`. `WARN`: files in `run/<bot>/notes` that `are not valid notes` (that bot then has no passing line); and a separate `WARN` for notes that `were set aside after failed wakes` (`run/<bot>/notes/*.failed`) | Show the user the file names and let them decide: delete the invalid files; for a set-aside note, read it and leave it again with `/tell` or delete it |
| `sessions` | One line per bot, from `session_messages`. `PASS`: `messages from your other sessions are delivered` (`accept`) or `messages from other sessions are refused` (`refuse`). Otherwise `WARN`: a message from a session in another permission mode `waits in a dialog nobody sees` | Set `session_messages` to `accept` or `refuse` with `/configure`; the user chooses which |
| `online` | Only with `--online`: Discord accepts the bot's token | Reset the token in the Discord Developer Portal and store the new one with `/configure` |
| `relay` | Claude Code is new enough to relay permission prompts for a non-`bypass` mode | Update Claude Code to 2.1.234 or later |
| `logs` | The log folder exists with mode 0700; no tokens in log files | Fix the mode, or `/update` if the folder is missing. For a token: reset it in the Developer Portal, store the new one with `/configure`, delete the named file |

## Rules

- Do not apply a fix until the user agrees.
- Never open `bots.json`, or a log file the `logs` check names, with Read or `cat`: they contain tokens.
- If `--online` was not used and a bot is silent with no `FAIL` explaining it, offer to run it.
