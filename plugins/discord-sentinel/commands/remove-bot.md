---
name: remove-bot
description: Unregister a Discord bot from the sentinel pool
allowed-tools: Bash(~/.claude/discord-sentinel/doctor:*)
argument-hint: "<name>"
---

# Remove Bot from Sentinel Pool

## Step 1: Validate

`bots.json` holds the bot tokens. Never open it with Read or `cat`.

List the registered bots (the keys of `bots`, each with its `label`):
```bash
~/.claude/discord-sentinel/doctor --status
```
If that file does not exist, the install is older than 2.0 or absent: point to `/update` or `/install` and stop.

If no name was provided, ask which to remove. Check that the bot is in the list.

## Step 2: Confirm

Show the bot's details and ask for confirmation:
> "Remove bot **<name>** (<label>)? This will disconnect it, kill any active session and delete its saved conversation state. Personality file and channel config will be preserved."

## Step 3: Remove

```bash
~/.claude/discord-sentinel/remove-bot "<name>"
```

## Step 4: Optional cleanup

Ask if they want to also remove:
- Personality file: `~/.claude/discord-sentinel/personalities/<name>.md`
- Channel config: `~/.claude/channels/discord-<name>/`
