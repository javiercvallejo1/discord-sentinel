---
name: doctor
description: Diagnose the sentinel install and explain why a bot is silent
allowed-tools: Read, Bash(~/.claude/discord-sentinel/doctor:*)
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
| `deps` | bun, jq, screen, curl, claude | Install the missing tool |
| `service` | launchd / systemd service | `/sentinel start`, then `/sentinel logs` |
| `version` | Deployed daemon matches the installed plugin | `/update` |
| `registry` | `bots.json`: valid, mode 0600, `owner_id`, bot names, `permission_mode` | `/configure`, or `chmod 600` the file |
| `project` | The bot's project folder exists | Create it, or change it with `/configure` |
| `trust` | Claude Code trusts the project folder | Run `claude` in that folder once and accept the prompt |
| `personality` | The bot has a personality file | Write one with `/configure` |
| `lock` | Session lock and `screen` session agree | `/sentinel status`; attach with `screen -r claude-<bot>` |
| `pin` | The saved conversation's transcript exists | Nothing to repair: the next session starts fresh |
| `relay` | Claude Code is new enough to relay permission prompts for a non-`bypass` mode | Update Claude Code to 2.1.234 or later |
| `logs` | Log folder permissions; no tokens in log files | Reset that bot's token in the Discord Developer Portal, save the new one in `bots.json`, delete the named file |

## Rules

- Do not apply a fix until the user agrees.
- Never open `bots.json`, or a log file the `logs` check names, with Read or `cat`: they contain tokens.
- If `--online` was not used and a bot is silent with no `FAIL` explaining it, offer to run it.
