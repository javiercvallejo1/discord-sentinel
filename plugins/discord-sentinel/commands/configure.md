---
name: configure
description: Reconfigure Discord Sentinel settings — owner ID, default project, bot personalities, approval hook, or session options
allowed-tools: Read(~/.claude/discord-sentinel/personalities/**), Bash(~/.claude/discord-sentinel/doctor:*)
---

# Configure Discord Sentinel

Help the user reconfigure their sentinel setup.

`bots.json` holds the bot tokens. Never open it with Read or `cat`.

## Show the current values

Before asking anything, run exactly this:
```bash
~/.claude/discord-sentinel/doctor --status
```
If the file does not exist, the install is older than 2.0 or absent: point to `/update` or `/install` and stop. If `config` is null, stop: if the command reported that `bots.json` is not valid JSON, point to `/doctor`; otherwise the sentinel is not set up, so point to `/install`.

Show `config` (`owner_id`, `default_project`) and, for each entry in `bots`, its `label`, `project`, `model`, `effort`, `permission_mode`, `approval_channel`, `idle_timeout_minutes`, `timeout_hours`, `auto_recover_rate_limit`, `plugins`, `new_conversation_after_hours`, `projects`, `current_project`, `conversation` and `personality`. `--status` may not list `session_messages`: if it is missing, run `~/.claude/discord-sentinel/doctor` and read the bot's `sessions` line, which says whether messages from other sessions are delivered, refused, or neither is set. Settings are shown as written in `bots.json`; `null` means unset, so `permission_mode` is `bypass`, `project` is `config.default_project`, `plugins` means every plugin and `new_conversation_after_hours` means never. `conversation` says what the next message does: `pinned` (the saved conversation will be resumed), `new-on-next-message` (a saved-conversation file exists but will not be resumed: `/new` was sent, it is gone or unusable, it is from another folder, or, with the daemon running, it is expired) or `none` (no saved conversation yet); a `plugins` that is not a list of text, or a `new_conversation_after_hours` that is not a number, shows as `null` and is ignored; if `installed_plugins` is missing from the output, the install is older than 2.1 and ignores `plugins` and `new_conversation_after_hours`: point to `/update` and do not write them. The exception is `owner_id`, which is also `null` when the file holds something other than a quoted string (a number, boolean, array or object); `~/.claude/discord-sentinel/doctor` says which. An empty or `null` `owner_id` means every DM is ignored.

## Choose what to change

Ask what they want to change:

1. **Owner ID** — update `_config.owner_id` in bots.json. It must be a quoted string (the template below writes one); any other type is ignored, and the doctor fails on it. The daemon updates each bot's allowlist to match
2. **Default project** — update `_config.default_project` in bots.json
3. **Bot personality** — edit a bot's personality file at `~/.claude/discord-sentinel/personalities/<name>.md`
4. **Approval hook** — enable or disable it per bot by setting or removing `approval_channel` (the ID of the DM channel with the bot) on the bot's entry in bots.json; it applies from the bot's next session
5. **Bot project** — change which project directory a bot works in; Claude Code must trust the new folder (put it inside a folder already used with Claude Code, or run `claude` there once and accept). A saved conversation belongs to the folder it was made in, so the bot's next message starts a new conversation there; the old one stays on disk
6. **Session options** — per-bot keys on the bot's entry in bots.json:
   - `model`: passed to `claude --model`; omit to inherit the user's default.
   - `effort`: passed to `claude --effort` (`low`, `medium`, `high`, `xhigh`, `max`); omit to inherit.
   - `permission_mode`: `bypass` (default) runs without permission prompts, while `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan` run in that Claude Code permission mode, with prompts sent to the owner's DM as Allow / Deny buttons by the Discord channel plugin (needs Claude Code 2.1.234 or later).
   - `idle_timeout_minutes`: ends the session after that many minutes with no activity, and the next DM resumes the same conversation; 0 or absent disables it.
   - `plugins`: the plugins the bot's sessions keep, besides the Discord channel plugin and `remember`, which are always kept; omit it for every plugin, `[]` for only those two. See "Limit a bot's plugins" below.
   - `new_conversation_after_hours`: a number; a wake starts a new conversation when the saved one was last written more than that many hours ago; omit it to never do so (text such as "8" is ignored). A conversation chosen with `/continue` is picked up however old it is. A long-lived conversation grows with every wake, so this keeps costs down; the previous conversation stays on disk.
   - `session_messages`: `accept` or `refuse`, for messages from the user's other Claude Code sessions. See "Messages from other sessions" below.

   `idle_timeout_minutes` applies to a running session as soon as the file is saved, as do `timeout_hours` and `auto_recover_rate_limit`; `model`, `effort` and `permission_mode` (like `project`, `approval_channel`, `plugins`, `new_conversation_after_hours` and `session_messages`) apply from the bot's next session. No daemon restart is needed.
7. **Projects** — add, change or remove the extra project folders of a bot (`projects`); see "Edit a bot's projects" below
8. **Bot token** — replace a token that was reset in the Discord Developer Portal: follow "Replace a bot token" below

For personality changes, read the current personality file, ask what to change, and rewrite it.

## Editing bots.json

Confirm the bot is listed in `bots` before editing it, because a misspelled name would create a new entry.

Edit with `jq` through a temp file beside it, written under `umask 077`; never through `/tmp`. The sentinel hot-reloads the file.

```bash
cd ~/.claude/discord-sentinel
# Set a text value
( umask 077; jq --arg name "<name>" --arg value "<value>" '.[$name].permission_mode = $value' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
# Set a number
( umask 077; jq --arg name "<name>" --argjson value 30 '.[$name].idle_timeout_minutes = $value' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
# Remove a key
( umask 077; jq --arg name "<name>" 'del(.[$name].model)' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
# Keep only these plugins (each id single-quoted; an empty list is `.plugins = []` with no --args)
( umask 077; jq --arg name "<name>" '.[$name].plugins = $ARGS.positional' bots.json --args '<id1>' '<id2>' > bots.json.tmp ) && mv bots.json.tmp bots.json
# Global settings (owner_id, default_project)
( umask 077; jq --arg value "<value>" '._config.owner_id = $value' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```

## Limit a bot's plugins

Use the `installed_plugins` array (sorted plugin ids) of the `doctor --status` output you already have, and never read the plugins file or `bots.json` yourself. Ask which of these the bot should have:

- **Every plugin**: remove the `plugins` key (the "Remove a key" template).
- **Only the always-kept plugins**: set `plugins` to `[]`.
- **A list**: show the installed ids and let the user pick; do not offer `discord@claude-plugins-official` or `remember@claude-plugins-official`, which are always kept. An entry is a full id (`name@marketplace`) or a bare `name`, which matches every installed plugin with that name. Only pass entries made of letters, digits, `.`, `_`, `-` and `@` to the shell, each in single quotes; refuse anything else.

Tell the user, before writing: the Discord channel plugin and `remember` are always kept, whatever the list says; plugins left out do not load in that bot's sessions, so their hooks stop running there (nothing is uninstalled and their own sessions are unaffected). It applies from the bot's next session. If `installed_plugins` is empty, the plugin list could not be read or nothing is installed: a `plugins` setting has no effect until it can (an entry that matches nothing is ignored, and `/doctor` warns about it).

For `new_conversation_after_hours`, ask for a number of hours above 0 (digits and at most one decimal point; pass it with `--argjson` as in the "Set a number" template), or remove the key to turn it off.

## Messages from other sessions

Explain the choices before writing, and let the user choose:

- `accept`: messages from their other sessions are delivered to the bot, from any permission mode. The bot treats them as another session's, not as the user's.
- `refuse`: the bot does not act on them, and the sender is told.
- Not set (remove the key): Claude Code's own default applies, and a message from a session in another permission mode waits in a dialog on the bot's hidden screen and expires.

Write only the exact word `accept` or `refuse` (any other value is ignored):
```bash
cd ~/.claude/discord-sentinel
( umask 077; jq --arg name "<name>" --arg value "<accept or refuse>" '.[$name].session_messages = $value' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```
It applies from the bot's next session. To confirm, run `~/.claude/discord-sentinel/doctor` and show the bot's `sessions` line.

## Edit a bot's projects

`projects` maps a project name to an absolute folder, for the bots that switch with `/project`. `current_project` (from `doctor --status`) is the name the bot works in now; `default` is the bot's own `project`. Show the current entries first, then ask what to change:

- **Name**: lowercase letters, digits, `-` and `_`, 1 to 32 characters, starting with a letter or digit (`^[a-z0-9][a-z0-9_-]{0,31}$`). `default` is reserved and cannot be used. Refuse any other name.
- **Folder**: an absolute path (it starts with `/`). Check that it exists with `ls -d '<folder>'` and warn if it does not: the bot does not create a project's folder, and a switch to it is refused until it exists. Remind the user that Claude Code must trust the folder (a subfolder of one already used with Claude Code is fine, or run `claude` there once and accept).
- **Changing a folder** that has a saved conversation: that conversation belongs to the old folder, so the project's next conversation starts new.
- **Removing** the project the bot works in now sends the bot back to `default` the next time the daemon looks. To change the project a bot works in, the owner sends `/project <name>` in Discord; `/configure` does not switch.
- The change shows at once for a sleeping bot's `/project`, and in a running session from its next launch.

```bash
cd ~/.claude/discord-sentinel
# Add or change a project (the name and folder as --arg values, never pasted into the filter)
( umask 077; jq --arg name "<name>" --arg project "<project-name>" --arg folder "<folder>" '.[$name].projects[$project] = $folder' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
# Remove a project (and the key itself when it was the last one)
( umask 077; jq --arg name "<name>" --arg project "<project-name>" 'del(.[$name].projects[$project]) | if (.[$name].projects | length) == 0 then del(.[$name].projects) else . end' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```

If `projects` exists but is not an object, the daemon ignores it: replace it with an object (remove the key first, then add the entries).

## Replace a bot token

**Never put the token in a shell command**: command lines can be read by other users of the machine. Hand it over in a file.

1. Clear any token file left by an earlier attempt:
```bash
rm -f ~/.claude/discord-sentinel/run/.token-<name>
```
2. With the **Write** tool, create `.claude/discord-sentinel/run/.token-<name>` under the user's home directory (absolute path), holding the new token and nothing else.
3. Store it:
```bash
cd ~/.claude/discord-sentinel
( umask 077; jq --arg name "<name>" --rawfile raw run/.token-<name> '(($raw | split("\n")[0]) // "" | gsub("^\\s+|\\s+$"; "")) as $token
  | if $token == "" then error("the token is empty") elif has($name) | not then error("no such bot") else .[$name].token = $token end' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```
4. Whether or not step 3 succeeded, delete the token file (and any temp file it left):
```bash
rm -f ~/.claude/discord-sentinel/run/.token-<name> ~/.claude/discord-sentinel/bots.json.tmp
```

The daemon reconnects the bot with the new token. Never print or repeat the token.

## Confirm the change

After each edit, run `~/.claude/discord-sentinel/doctor --status` again and show the new value of what changed. If it is not what was intended, say so. Personality and token changes do not appear there: show the saved personality file's changes, and for a token report only whether the command succeeded.
