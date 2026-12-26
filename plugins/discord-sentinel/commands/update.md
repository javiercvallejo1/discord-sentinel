---
name: update
description: Update the sentinel daemon to match the latest plugin version
---

# Update Discord Sentinel

Refresh the plugin, let the daemon at `~/.claude/discord-sentinel/` update itself from it, then check the result. Works on macOS (launchd), Linux (systemd) and Windows (Startup folder). `bots.json`, personalities, locks and logs are preserved.

## Step 1: Refresh the plugin

Run these in order. If either fails, show the error and stop.

```bash
claude plugin marketplace update discord-sentinel
```
```bash
claude plugin update discord-sentinel@discord-sentinel
```

The second command says a restart is required. That applies to this Claude Code session loading the new commands, not to the daemon.

## Step 2: Find the target version

```bash
jq -r '.plugins["discord-sentinel@discord-sentinel"] | max_by(.lastUpdated).installPath' ~/.claude/plugins/installed_plugins.json
```
If this fails or prints `null`, the plugin is not recorded as installed: say so and stop. Otherwise the output is `<installPath>`. Read its version:
```bash
jq -r .version "<installPath>/.claude-plugin/plugin.json"
```

Do not use `${CLAUDE_PLUGIN_ROOT}` here: in this session it still points at the old version.

## Step 3: Wait for the daemon

The daemon syncs itself from the installed plugin within about a minute and restarts. Check its status file about every 15 seconds, for 90 seconds at most, until it shows the target version with `fresh=true`. Put the target version in place of `<target>`:
```bash
f=~/.claude/discord-sentinel/status.json
for try in 1 2 3 4 5 6 7; do
  seen=$(jq -r '"\(.version) fresh=\((now - (.updated_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)) <= 120)"' "$f" 2>/dev/null || echo "no status")
  [ "$seen" = "<target> fresh=true" ] && break
  [ "$try" -lt 7 ] && sleep 15
done
echo "$seen"
```
`no status` is normal while a daemon older than 2.0 is still running.

If the daemon reports a version **newer** than the target, say so and skip Step 4: reinstalling would downgrade it.

## Step 4: Reinstall if it did not sync

Only if Step 3 ended without the target version and `fresh=true`. First see why, from the daemon log:
```bash
find ~/.claude/discord-sentinel/logs -name 'sentinel-????-??-??.log' 2>/dev/null | sort | tail -n 2 |
  while read -r f; do grep 'Auto-sync' "$f"; done | tail -n 5 |
  sed -E 's/[A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/[redacted token]/g'
```
Judge by recent lines about the target version:
- `not installed` (installing dependencies or the new daemon's self-check failed) or `Auto-sync failed`: **do not run the installer**, which would deploy that version without the check. The previous version keeps running and the daemon retries in an hour. Report the line, point to `/sentinel logs`, and go to Step 5.
- `restart waiting for <bot> to finish waking`: the update is deployed and the restart is waiting for that bot to answer. Do not reinstall; tell the user to run `/update` again shortly, and go to Step 5.

Otherwise (a daemon older than 2.0, a stopped daemon, or no explanation), tell the user, then run the installer, which copies the files and restarts the service:
```bash
bash "<installPath>/scripts/install-daemon.sh" "<installPath>"
```
If it fails, show the error and continue to Step 5. Otherwise check the status file again as in Step 3.

## Step 5: Run the doctor

```bash
~/.claude/discord-sentinel/doctor
```
Explain any `WARN` or `FAIL` line. If the file does not exist, the 2.0 files were not deployed: say so.

If the `service` line says the unit ends bot sessions whenever the daemon restarts (Linux), the daemon updated itself but the service unit is still the old one. Unless Step 4 told you not to run the installer, tell the user, run the installer command from Step 4 once to rewrite the unit, and run the doctor again.

If the `memory` line is a `FAIL`, the required `remember` plugin is missing or turned off. Do the "Remember plugin" step of `/install`: say that it is required, install it with `claude plugin install remember@claude-plugins-official` (or, if it is only turned off, give the enable command the line quotes), and if the user refuses, say that bots keep no memory. This does not hold up the update: the daemon already runs the new version.

## Report

State the daemon version now running, whether it synced itself or was reinstalled, and the doctor result. If it is not running the target version, say the update did not complete and point to `/sentinel logs`. Remind the user to restart Claude Code to load the new commands.
