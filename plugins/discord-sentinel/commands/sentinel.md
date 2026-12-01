---
name: sentinel
description: Manage the sentinel daemon — start, stop, status, or view logs
allowed-tools: Read, Bash(jq:*), Bash(ls:*), Bash(uname:*), Bash(date:*), Bash(launchctl list:*), Bash(systemctl --user is-active:*), Bash(systemctl --user status:*)
argument-hint: "<start|stop|status|logs>"
---

# Sentinel Daemon Management

Manage the Discord Sentinel daemon service: launchd on macOS (`com.claude.discord-sentinel`), a systemd user unit on Linux (`claude-discord-sentinel`).

`bots.json` holds the bot tokens. Never open it with Read or `cat`; query it only with `jq` filters that select non-secret fields.

## Parse the action

The user should provide one of: `start`, `stop`, `status`, `logs`

If no action provided, show usage and current status.

## Detect OS

Always check the OS first:
```bash
uname -s
```
`Darwin` is macOS.

## Actions

### start

**macOS:**
```bash
launchctl load ~/Library/LaunchAgents/com.claude.discord-sentinel.plist
```

**Linux:**
```bash
systemctl --user start claude-discord-sentinel
```

Confirm it started by checking status.

### stop

**macOS:**
```bash
launchctl unload ~/Library/LaunchAgents/com.claude.discord-sentinel.plist
```

**Linux:**
```bash
systemctl --user stop claude-discord-sentinel
```

### status

1. Check the service.

**macOS** (running only if the output includes a `"PID"` line):
```bash
launchctl list com.claude.discord-sentinel 2>/dev/null || echo "Sentinel: not loaded"
```

**Linux:**
```bash
systemctl --user status claude-discord-sentinel --no-pager
```

2. Read the daemon's status file (it contains no tokens):
```bash
jq '. + {fresh: ((now - (.updated_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)) <= 120)}' ~/.claude/discord-sentinel/status.json 2>/dev/null || echo "status.json: unavailable"
```

If `fresh` is `true`, report:
- the daemon's `version`, `pid`, `started_at` and `updated_at` (times are UTC);
- for each bot, its `status` and, when `session` is not null, the session's `pid`, `started_at`, `session_id` (may be null) and whether it is `ready` or still starting.

If the service check says the daemon is not running, say so: the file was written just before it stopped.

3. **Fallback**, only when the file is unavailable (an older daemon does not write it) or `fresh` is `false` (more than two minutes old: the daemon is probably stopped or stuck). Say which, then read the lock files:
```bash
find ~/.claude/discord-sentinel/locks -name '*.lock' 2>/dev/null | while read -r lock; do
  pid=$(cat "$lock")
  if kill -0 "$pid" 2>/dev/null; then state="active"; else state="stale lock"; fi
  echo "$(basename "$lock" .lock): $state (PID $pid)"
done
```

Bots without a lock are idle if the daemon is running, offline if not. List all names with:
```bash
jq -r 'keys[] | select(. != "_config")' ~/.claude/discord-sentinel/bots.json
```
If `bots.json` is missing, say the sentinel is not set up and suggest `/install`.

### logs

Both services write to files in `~/.claude/discord-sentinel/logs/`. Daily log names use the UTC date. Keep the `sed` filter: it masks bot tokens that may appear in logs. Never show log lines without it.

**macOS and Linux:**
```bash
L=~/.claude/discord-sentinel/logs
{ tail -n 50 "$L/sentinel-$(date -u +%Y-%m-%d).log" 2>/dev/null || tail -n 50 "$L/sentinel-stderr.log"; } |
  sed -E 's/[A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/[redacted token]/g'
```

If neither file exists, say there are no logs yet.

**Linux only**, if the service fails to start or keeps restarting, also check systemd's own messages:
```bash
journalctl --user -u claude-discord-sentinel -n 50 --no-pager |
  sed -E 's/[A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/[redacted token]/g'
```
