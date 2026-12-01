---
name: configure
description: Reconfigure Discord Sentinel settings — owner ID, default project, bot personalities, approval hook, or session options
allowed-tools: Read(~/.claude/discord-sentinel/personalities/**)
---

# Configure Discord Sentinel

Help the user reconfigure their sentinel setup. Ask what they want to change:

1. **Owner ID** — update `_config.owner_id` in bots.json
2. **Default project** — update `_config.default_project` in bots.json
3. **Bot personality** — edit a bot's personality file at `~/.claude/discord-sentinel/personalities/<name>.md`
4. **Approval hook** — enable or disable it per bot by setting or removing `approval_channel` (the ID of the DM channel with the bot) on the bot's entry in bots.json; it applies from the bot's next session
5. **Bot project** — change which project directory a bot works in; Claude Code must trust the new folder (put it inside a folder already used with Claude Code, or run `claude` there once and accept)
6. **Session options** — per-bot keys on the bot's entry in bots.json:
   - `model`: passed to `claude --model`; omit to inherit the user's default.
   - `effort`: passed to `claude --effort` (`low`, `medium`, `high`, `xhigh`, `max`); omit to inherit.
   - `permission_mode`: `bypass` (default) runs without permission prompts, while `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan` run in that Claude Code permission mode, with prompts sent to the owner's DM as Allow / Deny buttons by the Discord channel plugin (needs Claude Code 2.1.234 or later).
   - `idle_timeout_minutes`: ends the session after that many minutes with no activity, and the next DM resumes the same conversation; 0 or absent disables it.

   All of them apply from the bot's next session; no daemon restart is needed.

For personality changes, read the current personality file, ask what to change, and rewrite it.

## Editing bots.json

`bots.json` holds the bot tokens. Never open it with Read or `cat`. To see the registered bots and their current model, effort, permission mode and project, run `~/.claude/discord-sentinel/doctor --status`; confirm the bot is listed before editing it, because a misspelled name would create a new entry.

Edit with `jq` through a temp file beside it, written under `umask 077`; never through `/tmp`. The sentinel hot-reloads the file.

```bash
cd ~/.claude/discord-sentinel
# Set a text value
( umask 077; jq --arg name "<name>" --arg value "<value>" '.[$name].permission_mode = $value' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
# Set a number
( umask 077; jq --arg name "<name>" --argjson value 30 '.[$name].idle_timeout_minutes = $value' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
# Remove a key
( umask 077; jq --arg name "<name>" 'del(.[$name].model)' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
# Global settings (owner_id, default_project)
( umask 077; jq --arg value "<value>" '._config.owner_id = $value' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```
