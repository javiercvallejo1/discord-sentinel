# Updating and removing

## Updating

From Discord, send any bot `/update`. It refreshes the plugin's marketplace and compares versions. If you have the newest, it says so. If a newer one is out, it answers "Installing 2.8.0", updates the plugin, and the daemon then updates itself as described below: you get a message when it restarts, or one with what to run by hand if a step failed. Sessions keep running. A second `/update` while one is running says so.

Once a day, starting a few minutes after the daemon starts, it does the same look by itself and DMs you once per new version: "Version 2.8.0 is out (you have 2.7.0). Send /update to install it." The version it has told you about is kept in `update-told` in the sentinel folder, so a restart does not repeat it. Set `"check_updates": false` in `_config` to turn the daily look off. With `SENTINEL_DISABLE_AUTOSYNC=1` there is no daily look and `/update` answers that the install is updated by hand.

From a terminal, run:

```
/update
```

(in Claude Code)

It refreshes the plugin, waits for the daemon to update itself from it (about a minute), reinstalls the daemon if that does not happen (unless the new version was rejected), and runs the doctor, rewriting an old service unit if the doctor asks. Restart Claude Code afterwards to load new commands. Your bots and personalities are kept.

The daemon also updates itself whenever it finds a newer installed version of the plugin. It installs dependencies first and checks that the new daemon loads before replacing itself; if either fails, the previous version keeps running, you get a DM, and it retries in an hour. A restart waits while a bot is waking.

## Upgrading from 1.x

Update the plugin, restart Claude Code, then run `/update`:

```bash
claude plugin marketplace update discord-sentinel
claude plugin update discord-sentinel@discord-sentinel
```

Run `/doctor` afterwards. If it reports a token in a log file, reset that bot's token in the Developer Portal, store the new one with `/configure`, and delete the file.

On Linux, run `/update` even if the daemon has already updated itself: the 1.x service unit ends running bot sessions whenever the daemon restarts, and `/update` rewrites it.

What changes:

- The DM that wakes a bot is answered, so you no longer retype it.
- Each bot's first session after the upgrade continues the newest conversation in its project folder, as before. From then on, each bot resumes its own.
- The plugin no longer installs global hooks.
- `sentinel-lock.sh` and the SessionStart hook are gone. Starting a bot session by hand, outside the daemon, is no longer supported.
- `/sleep` still works.
- `owner_id` must be a quoted string in `bots.json`.
- Daily daemon logs older than 30 days are deleted.
- `remember` is required: after the upgrade `/doctor` reports a `memory` failure until it is installed (`claude plugin install remember@claude-plugins-official`).

See the [changelog](../CHANGELOG.md) for everything else.

## Upgrading from 2.0

Run `/update`; nothing in `bots.json` has to change. Afterwards `/doctor` reports a `memory` failure until the required `remember` plugin is installed: `claude plugin install remember@claude-plugins-official`. The failure does not hold up the update or the daemon; without the plugin, bots keep no memory between conversations.

## Uninstall

```bash
~/.claude/discord-sentinel/uninstall                      # service, daemon files and running sessions
claude plugin uninstall discord-sentinel
claude plugin marketplace remove discord-sentinel
```

Your bot data is kept. To delete it too, including stored tokens:

```bash
rm -rf ~/.claude/discord-sentinel
rm -rf ~/.claude/channels/discord-*
```

## A second install

To try a version beside your live one, set `SENTINEL_DIR` to another folder and `SENTINEL_SKIP_SERVICE=1` when running `scripts/install-daemon.sh`; a second folder cannot be installed as a service. You start that daemon yourself (add `SENTINEL_DISABLE_AUTOSYNC=1` to keep it on the version you installed), and its uninstall and doctor leave the service alone. Register each bot in only one install: channel folders and `screen` session names are shared by the whole machine.
