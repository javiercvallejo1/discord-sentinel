---
name: install
description: Set up the Discord Sentinel daemon and its service, and install the remember plugin for bot memory
---

# Discord Sentinel — Setup Wizard

Guide the user through setting up the Discord Sentinel system. Follow these steps in order:

## Step 1: Check prerequisites

Run these checks:
- `which bun` — bun runtime is required
- `which claude` — Claude CLI must be installed
- `which jq` — jq is needed for bot management
- `which screen` — screen is needed for session spawning (not on Windows: see below)

If any are missing, tell the user how to install them and stop.

On Windows (Git Bash, `uname -s` starts with MINGW or MSYS) there is no screen and none is needed: each session runs in a window of its own, and the install script puts a stand-in `screen` in `~/.local/bin`. bun must be 1.5 or later (`winget upgrade Oven-sh.Bun`). If `which bun` fails right after installing it, Claude Code was started before: ask the user to restart it.

## Step 2: Check for plugins

### Discord channel plugin (required)

Check if the discord channel plugin is installed:
```bash
claude plugin list 2>/dev/null | grep -q 'discord@claude-plugins-official' && echo "installed" || echo "missing"
```

If NOT installed, install it — **this plugin is required** for bots to send and receive Discord messages:
```bash
claude plugin install discord@claude-plugins-official
```

The install script (Step 3) will also do this automatically, but surfacing it here makes the dependency explicit.

### Remember plugin (required)

Check if the remember plugin is installed:
```bash
claude plugin list 2>/dev/null | grep -q 'remember@claude-plugins-official' && echo "installed" || echo "missing"
```

If it is missing, say in one sentence what it does (it lets a bot keep what matters between conversations and become more personal over time), then install it:
```bash
claude plugin install remember@claude-plugins-official
```

It is required, so do not ask whether to install it. If the user refuses, continue, and tell them that `/doctor` reports the missing plugin as a failure and that bots keep no memory without it.

## Step 3: Install the daemon

Run the install script:
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/install-daemon.sh" "${CLAUDE_PLUGIN_ROOT}"
```

This copies sentinel files to `~/.claude/discord-sentinel/`, installs dependencies, registers the service (launchd on macOS, a systemd user unit on Linux, a Startup folder entry on Windows), and starts it.

## Step 4: Configure owner

Ask the user for their Discord user ID:
> "What's your Discord user ID? (Enable Developer Mode in Discord → right-click your name → Copy User ID)"

Also ask for their default project directory (suggest the current working directory).

Then update bots.json with both values:
```bash
cd ~/.claude/discord-sentinel
( umask 077; jq --arg id "<USER_ID>" --arg project "<PROJECT_DIR>" '._config.owner_id = $id | ._config.default_project = $project' bots.json > bots.json.tmp ) && mv bots.json.tmp bots.json
```

The owner ID is required: bots ignore every DM until it is set.

## Step 5: Add first bot

Ask: "Do you want to add your first bot now?"

If yes, guide them to run `/add-bot` with their bot name; it asks for the token.

## Done

Tell the user:
- Sentinel is running and will auto-start on login
- Use `/add-bot` to register Discord bots
- Use `/sentinel status` to check the daemon
- Use `/bots` to see registered bots
