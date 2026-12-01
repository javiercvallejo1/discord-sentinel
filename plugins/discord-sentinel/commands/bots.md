---
name: bots
description: List all registered bots and their current status
allowed-tools: Read, Bash(jq:*), Bash(ls:*), Bash(uname:*), Bash(date:*), Bash(launchctl list:*), Bash(systemctl --user is-active:*), Bash(systemctl --user status:*)
---

# List Bots

Show every registered bot with its status, session and settings.

`bots.json` holds the bot tokens. Never open it with Read or `cat`; query it only with the `jq` filter below, which selects non-secret fields.

## Step 1: Read the daemon's status file

```bash
jq '. + {fresh: ((now - (.updated_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)) <= 120)}' ~/.claude/discord-sentinel/status.json 2>/dev/null || echo "status.json: unavailable"
```

If `fresh` is `true`, use this output and skip Step 2. It holds the daemon's `version`, `pid`, `started_at` and `updated_at`, and per bot: `label`, `status`, `project`, `model`, `effort`, `permission_mode` and `session` (`null`, or `pid`, `started_at`, `session_id`, `ready`). Times are UTC.

## Step 2: Fallback to lock files

Use this when the file is unavailable (an older daemon does not write it, or none is installed) or `fresh` is `false` (it is more than two minutes old, so the daemon is probably stopped or stuck). Do not present values from a stale file as current.

Registry:
```bash
jq '{default_project: ._config.default_project, bots: (del(._config) | map_values({label, project, model, effort, permission_mode}))}' ~/.claude/discord-sentinel/bots.json
```
If `bots.json` is missing, say the sentinel is not set up, suggest `/install`, and stop.

Live sessions:
```bash
find ~/.claude/discord-sentinel/locks -name '*.lock' 2>/dev/null | while read -r lock; do
  pid=$(cat "$lock")
  if kill -0 "$pid" 2>/dev/null; then state="active"; else state="stale lock"; fi
  echo "$(basename "$lock" .lock): $state (PID $pid)"
done
```

Daemon service:
```bash
if [ "$(uname -s)" = "Darwin" ]; then
  launchctl list com.claude.discord-sentinel 2>/dev/null || echo "Sentinel: not loaded"
else
  systemctl --user is-active claude-discord-sentinel
fi
```
On macOS the daemon is running only if the output includes a `"PID"` line.

A bot with a live lock is `active`. Any other bot is `idle` if the daemon is running and `offline` if not; mention stale locks. In the table, Session is `active (PID)` or `—` (start time and readiness are unknown), and the settings are the configured ones: a missing `project` means `default_project`, and a missing `permission_mode` means `bypass`. Daemons older than 2.0 run every bot in `bypass`, whatever is configured.

## Step 3: Personality files

```bash
ls ~/.claude/discord-sentinel/personalities/ 2>/dev/null
```
A bot has a personality if `<name>.md` is listed.

## Step 4: Display

One table, one row per bot:

| Name | Label | Status | Session | Project | Model | Effort | Permission mode | Personality |

- **Session**: `ready since <time>` if `ready` is true, `starting since <time>` if not, `—` if `session` is null.
- **Model** / **Effort**: show `default` when null or unset.
- **Personality**: yes / no.

Under the table, state the daemon's version, PID and last update, or say that the data came from the fallback and why.
