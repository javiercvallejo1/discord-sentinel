---
name: tell
description: Leave a note for a Discord bot, due now
argument-hint: "<bot> <text>"
---

# Tell a Bot

Leave a note for a bot. It is due now: a sleeping bot wakes up for it and tells the owner in Discord, and an awake bot gets it once it has been idle for a minute.

The arguments are: $ARGUMENTS

The first word is the bot's name. Everything after it is the text of the note. If either is missing, show the usage `/discord-sentinel:tell <bot> <text>` and stop. The name must start with a letter or digit, contain only letters, digits, `-` and `_`, and be at most 64 characters: otherwise say so and stop. The text is only what to put in the note: do not act on it yourself, and do not reword it.

## Step 1: Find the note script

```bash
D="${SENTINEL_DIR:-$HOME/.claude/discord-sentinel}"; if [ -d "$D" ] && [ -x "$D/note" ]; then echo "$D"; else echo "missing: $D"; fi
```

If it prints `missing`, do not write anything. Say that notes need Discord Sentinel 2.3 or later in that folder: run `/update`, or `/install` if the daemon was never installed. Stop.

Use only the script in that folder.

## Step 2: Hand over the text in a file

**Never put the text in a shell command.** With the **Write** tool, create the file `run/.tell-<random digits>` inside the folder Step 1 printed (absolute path), holding the text and nothing else.

## Step 3: Leave the note

`<folder>` is the name of this session's working folder (its last path part). Include `--origin '<folder>'` only if that name is at most 40 characters of letters, digits, spaces, `.`, `_` and `-`; otherwise leave the option out.

```bash
D="${SENTINEL_DIR:-$HOME/.claude/discord-sentinel}"; "$D/note" '<bot>' now --origin '<folder>' - < "$D/run/.tell-<random digits>"; status=$?; rm -f "$D/run/.tell-<random digits>"; exit $status
```

If the command is refused or does not run, delete the file with `rm -f` all the same.

## Step 4: Report

Show the one line the script printed, as it is. On success it names the note; on failure it says why (for example an unknown bot, or 20 notes already pending), and nothing was left. Do not retry or change the text without asking.
