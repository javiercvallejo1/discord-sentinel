---
name: add-bot
description: Register a new Discord bot with the sentinel — sets up personality and optional approval hook
allowed-tools: Read(~/.claude/discord-sentinel/personalities/**), Bash(~/.claude/discord-sentinel/doctor:*)
argument-hint: "[name]"
---

# Add Bot to Sentinel Pool

Register a new Discord bot with personality and optional approval hook.

`bots.json` holds the bot tokens. Never open it with Read or `cat`, and never print or repeat a token.

## Step 1: Get bot details

Ask for the name, if it wasn't provided as an argument, and for the token (if the user already gave the token, use it; don't ask again):
- **Bot name**: short identifier (e.g., "data-bot", "assistant"). Used for screen sessions, files, and commands.
- **Bot token**: from the Discord Developer Portal (Applications → Bot → Token)

Validate:
- Name starts with a letter or digit, contains only letters, digits, `-` and `_`, and is at most 64 characters
- Name is not already registered: it must not be a key of `bots` in the output of `~/.claude/discord-sentinel/doctor --status` (if that file does not exist, the install is older than 2.0 or absent: point to `/update` or `/install` and stop)

## Step 2: Project directory

Ask: "What project directory should this bot work in?"

Suggest the current working directory as default. The bot will `cd` to this directory when a session starts.

Claude Code must trust this folder, or its trust prompt blocks the bot's session. Recommend a folder inside one the user already uses with Claude Code (see Step 6).

If the directory doesn't exist it will be created automatically — no action needed from the user.

## Step 2b: Model (optional)

Ask: "Which Claude model should this bot use?"

Options to offer:
- **Inherit from settings.json** (default) — bot uses whatever `~/.claude/settings.json` specifies. Update settings.json once to change all bots that inherit.
- **sonnet** — latest Sonnet tier (auto-updates within the tier as Anthropic ships new Sonnet versions)
- **opus** — latest Opus tier
- **opusplan** — Opus for planning, Sonnet for execution (Claude Code compound mode)
- A pinned full model ID, e.g. `claude-fable-5` — stays on that exact snapshot until manually changed

If the user wants to stay on the latest frontier model without manual updates, recommend **Inherit from settings.json** and updating `~/.claude/settings.json` when new models ship. If they want a specific bot to always use a particular model regardless of settings, use a pinned ID or tier alias.

If the user selects "Inherit" or skips, omit the model argument from the register command.

## Step 3: Personality

Ask the user:
> "Describe this bot's personality and role in a few sentences. For example: 'A data engineering assistant that helps with BigQuery, Dataform, and Python. Direct and technical, prefers showing code over explaining.'"

Take the user's description and **refine it** into a well-structured identity document. The identity.md should include:
- Who the bot is (role, expertise)
- Communication style (tone, verbosity, preferences)
- Domain knowledge (technologies, projects, context)
- Any behavioral guidelines

Save to `~/.claude/discord-sentinel/personalities/<name>.md`. If that file already exists (the name was used before), read it and ask before replacing it.

Show the user the generated personality and ask if they want to adjust it.

## Step 4: Approval hook (optional)

Ask: "Want to enable the approval hook? It sends dangerous commands (git push, rm -rf, etc.) to Discord for your approval before executing. Recommended for remote control."

If yes, ask for their DM channel ID (right-click the DM channel with the bot in Discord with Developer Mode enabled) and, after Step 5, store it as the bot's `approval_channel`:
```bash
cd ~/.claude/discord-sentinel
( umask 077; jq --arg name "<name>" --arg channel "<channel-id>" '.[$name].approval_channel = $channel' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```
The sentinel exports the approval variables to the bot's next session.

## Step 5: Register

**Never put the token in a shell command**: command lines can be read by other users of the machine. Hand it over in a file that `add-bot` reads and deletes.

1. Clear any token file left by an earlier attempt:
```bash
rm -f ~/.claude/discord-sentinel/run/.token-<name>
```
2. With the **Write** tool, create `.claude/discord-sentinel/run/.token-<name>` under the user's home directory (give Write the absolute path, not `~`). The file holds the token and nothing else. Its directory is private to the user.
3. Register the bot:
```bash
# Without model override (inherits from settings.json):
~/.claude/discord-sentinel/add-bot "<name>" --token-file ~/.claude/discord-sentinel/run/.token-<name> "<project-dir>"

# With model override (pass "" as the project directory to use the default project):
~/.claude/discord-sentinel/add-bot "<name>" --token-file ~/.claude/discord-sentinel/run/.token-<name> "<project-dir>" "<model>"
```

The project directory is created if it doesn't exist. `add-bot` deletes the token file when it reads it. If it refuses the command before that (for example a bad name), fix the problem and run it again, or delete the file with the command in item 1. Never leave it behind.

If the `add-bot` script is missing, the install is incomplete: delete the token file, point to `/install` or `/update`, and stop.

For the other per-bot options (effort, permission mode, idle timeout, plugins, new conversations, extra projects), point to `/configure`.

The sentinel watches bots.json and will automatically:
1. Provision channel config
2. Connect the bot to Discord
3. Set the bot to idle mode

## Step 6: Trust the project folder

Tell the user: a new subfolder of a folder Claude Code already trusts needs nothing. Otherwise, open a terminal, run `claude` in the project folder once and accept the trust prompt. If a bot does hit that prompt, the daemon ends the session and DMs the owner how to fix it.

## Step 7: Run the doctor

```bash
~/.claude/discord-sentinel/doctor
```
Explain every `WARN` or `FAIL` line about the new bot or the install, `trust` in particular. If the file does not exist, the install is older than 2.0: point to `/update`.

## Done

Tell the user:
- Bot is registered and idle (if the doctor reported a problem, say what is left to fix)
- DM the bot on Discord to start a session
- Personality file at `~/.claude/discord-sentinel/personalities/<name>.md` — editable anytime
- Run `/bots` to see all registered bots
