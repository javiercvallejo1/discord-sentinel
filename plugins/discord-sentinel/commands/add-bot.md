---
name: add-bot
description: Register a new Discord bot with the sentinel — sets up personality and optional approval hook
allowed-tools: Read(~/.claude/discord-sentinel/personalities/**), Bash(~/.claude/discord-sentinel/doctor:*)
argument-hint: "[name] [token]"
---

# Add Bot to Sentinel Pool

Register a new Discord bot with personality and optional approval hook.

`bots.json` holds the bot tokens. Never open it with Read or `cat`, and never print a token.

## Step 1: Get bot details

If name and token weren't provided as arguments, ask for them:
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

Register the bot using the CLI script:
```bash
# Without model override (inherits from settings.json):
~/.claude/discord-sentinel/add-bot "<name>" "<token>" "<project-dir>"

# With model override:
~/.claude/discord-sentinel/add-bot "<name>" "<token>" "<project-dir>" "<model>"
```

The project directory will be created automatically if it doesn't exist.

**If the add-bot script is missing**, write the entry directly to bots.json using jq. The schema for each bot entry is:

```json
{
  "<bot-name>": {
    "token": "<discord-bot-token>",
    "project": "<absolute-path-to-project-dir>",
    "label": "<display-name>",
    "model": "<optional-model-override>"
  }
}
```

Required fields:
- `token` (string) — Discord bot token
- `label` (string) — display name for the bot (usually same as the bot name)

Optional fields:
- `project` (string) — absolute path to project directory. If omitted, uses `_config.default_project`
- `model` (string) — Claude model to use for this bot's sessions. Accepts tier aliases (`sonnet`, `opus`, `haiku`, `opusplan`) or full model IDs (`claude-fable-5`, `claude-opus-4-8`, etc.), including a context-window suffix such as `claude-fable-5-1[1m]` — the sentinel shell-quotes the value. If omitted, inherits from `~/.claude/settings.json`.

Example jq command to add directly:
```bash
cd ~/.claude/discord-sentinel
( umask 077; jq --arg name "<name>" --arg token "<token>" --arg project "<dir>" --arg label "<name>" \
  '.[$name] = {token: $token, project: $project, label: $label}' \
  bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json

# With model override:
( umask 077; jq --arg name "<name>" --arg token "<token>" --arg project "<dir>" --arg label "<name>" --arg model "<model>" \
  '.[$name] = {token: $token, project: $project, label: $label, model: $model}' \
  bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```

For the other per-bot options (effort, permission mode, idle timeout), point to `/configure`.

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
