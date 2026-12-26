---
name: sentinel
description: Manage the sentinel daemon — start, stop, status, or view logs
allowed-tools: Bash(~/.claude/discord-sentinel/doctor:*), Bash(uname:*), Bash(launchctl list:*), Bash(systemctl --user is-active:*), Bash(systemctl --user status:*), Bash(bun ~/.claude/discord-sentinel/winhost.ts service-status)
argument-hint: "<start|stop|status|logs>"
---

# Sentinel Daemon Management

Manage the Discord Sentinel daemon service: launchd on macOS (`com.claude.discord-sentinel`), a systemd user unit on Linux (`claude-discord-sentinel`), a Startup folder entry on Windows (`discord-sentinel.cmd`).

`bots.json` holds the bot tokens. Never open it with Read or `cat`.

## Parse the action

The user should provide one of: `start`, `stop`, `status`, `logs`

If no action provided, show usage and current status.

## Detect OS

Always check the OS first:
```bash
uname -s
```
`Darwin` is macOS. `MINGW` or `MSYS` at the start is Windows (Git Bash).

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

**Windows** (keep the redirections: without them the command does not return):
```bash
cmd.exe //c "$(cygpath -w "$APPDATA/Microsoft/Windows/Start Menu/Programs/Startup/discord-sentinel.cmd")" </dev/null >/dev/null 2>&1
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

**Windows** (bot sessions keep running; the daemon starts again at the next sign-in):
```bash
bun ~/.claude/discord-sentinel/winhost.ts service-stop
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

**Windows** (running only if both the service and the daemon show a number):
```bash
bun ~/.claude/discord-sentinel/winhost.ts service-status
```

2. Read the daemon and bot state. Run exactly this, with no wrapper, pipe or extra command:
```bash
~/.claude/discord-sentinel/doctor --status
```

If the shell reports that the file does not exist, the install is older than 2.0 or absent: point to `/update` (or `/install` if the daemon was never installed) and stop.

It prints one JSON object. Report:
- the daemon's `version`, `pid`, `started_at` and `updated_at` (times are UTC);
- for each bot, its `status` and, when `session` is not null, the session's `pid`, `started_at`, `session_id` and whether it is `ready` or still starting (null values are unknown).

When `source` is `fallback`, `daemon` is null: the daemon's status is missing or more than two minutes old. Say so, and that the bot states come from lock files. If `service` disagrees with the check in step 1, say so.

### logs

Every service writes to files in `~/.claude/discord-sentinel/logs/`. The daemon writes one log per UTC day, `sentinel-YYYY-MM-DD.log`; a quiet day may have none, so read the newest one. Keep the `sed` filter: it masks bot tokens that may appear in logs. Never show log lines without it.

**On every system:**
```bash
L=~/.claude/discord-sentinel/logs
MASK='s/[A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/[redacted token]/g'
latest=$(ls "$L" 2>/dev/null | grep -E '^sentinel-[0-9]{4}-[0-9]{2}-[0-9]{2}\.log$' | sort | tail -n 1)
if [ -n "$latest" ]; then
  echo "== Daemon log: $latest"
  tail -n 50 "$L/$latest" | sed -E "$MASK"
else
  echo "No daemon log"
fi
if [ -s "$L/sentinel-stderr.log" ]; then
  echo "== Crash output captured by the service manager (sentinel-stderr.log, may be old)"
  ls -l "$L/sentinel-stderr.log"
  tail -n 20 "$L/sentinel-stderr.log" | sed -E "$MASK"
fi
```

Say which daemon log file you are showing and its date. Present `sentinel-stderr.log` separately, as crash output from the service manager: it is never pruned, so check its modification time before treating it as current. If neither exists, say there are no logs yet.

**Linux only**, if the service fails to start or keeps restarting, also check systemd's own messages:
```bash
journalctl --user -u claude-discord-sentinel -n 50 --no-pager |
  sed -E 's/[A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/[redacted token]/g'
```
