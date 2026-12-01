# Discord Sentinel

A [Claude Code](https://claude.ai/code) plugin that lets you run Claude Code sessions from Discord DMs. A small background daemon keeps your bots online; when you DM an idle bot, it starts a Claude Code session in that bot's project folder, and that session answers you in the same chat. Each bot has its own project, personality and settings. While a bot is idle it uses no Claude: no Claude process runs until your DM arrives.

- [Quickstart](#quickstart)
- [How a session lives](#how-a-session-lives)
- [Settings](#settings-botsjson)
- [Commands](#commands)
- [Permissions and security](#permissions-and-security)
- [When a bot is silent](#when-a-bot-is-silent)
- [Trusting the project folder](#trusting-the-project-folder)
- [Updating](#updating)
- [Upgrading from 1.x](#upgrading-from-1x)
- [Uninstall](#uninstall)

## Quickstart

### 1. Prerequisites

- macOS, or Linux with systemd user services (Ubuntu, Debian, Fedora, Arch, etc.). On Windows, use [WSL2](https://learn.microsoft.com/en-us/windows/wsl/install) and follow the Linux instructions inside it.
- [Claude Code](https://claude.ai/code) CLI, logged in with a claude.ai or Console account. Bots receive messages through Claude Code channels, which are a research preview and need that login.
- [Bun](https://bun.sh): `curl -fsSL https://bun.sh/install | bash`
- `jq`, `screen` and `curl`:

| System | Command |
|---|---|
| macOS | `brew install jq screen` |
| Ubuntu / Debian | `sudo apt install jq screen curl` |
| Fedora / RHEL | `sudo dnf install jq screen curl` |
| Arch | `sudo pacman -S jq screen curl` |

### 2. Create a Discord bot

Each bot needs its own application. Repeat these steps for every bot you want.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), click **New Application**, name it (this is the bot's display name) and click **Create**.
2. Open the **Bot** tab:
   - Click **Reset Token** and copy the token. Store it safely; you can't see it again.
   - Turn **Public Bot** off if others should not be able to add your bot to their servers.
   - Under **Privileged Gateway Intents**, enable **Message Content Intent**. This is **required**: without it the bot appears online but never responds.
3. Open **OAuth2** > **OAuth2 URL Generator**:
   - **Scopes**: `bot`
   - **Bot Permissions**: `Send Messages`, `Read Message History`, `Add Reactions` (needed for the approval hook), and optionally `Use External Emojis`.
4. Open the **Generated URL**, choose a server and click **Authorize**.

You and the bot must **share at least one server** to DM each other. If DMs don't work, check **User Settings** > **Privacy & Safety** > **Server Privacy Defaults** and allow direct messages from server members for that server.

### 3. Install

```bash
claude plugin marketplace add javiercvallejo1/discord-sentinel
claude plugin install discord-sentinel
```

Then, inside a Claude Code session:

```
/install
```

The wizard checks prerequisites, installs the daemon to `~/.claude/discord-sentinel/`, registers it as a service (launchd on macOS, a systemd user unit on Linux), installs the official Discord channel plugin, and asks for your Discord user ID and a default project folder. It also offers the [remember](https://github.com/Digital-Process-Tools/claude-remember) plugin, which gives bots memory across sessions.

To find your user ID: in Discord, enable **User Settings** > **Advanced** > **Developer Mode**, then right-click your own name and choose **Copy User ID**.

### 4. Add a bot and DM it

```
/add-bot agent-1
```

You paste the bot's token when asked, choose a [trusted project folder](#trusting-the-project-folder), describe the bot's personality, and optionally enable the approval hook. Then DM the bot. It wakes up and answers that message.

## How a session lives

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Waking: owner DM
    Waking --> Active: session reports ready
    Waking --> Idle: launch fails or trust prompt
    Active --> Idle: /sleep, idle timeout, hard timeout, session exit, stuck prompt
```

| State | What you see |
|---|---|
| Idle | The bot shows an idle status, "Watching Idle — *project* — DM to start". |
| Waking | The bot replies that it is waking, then connects as the Claude session. Your message is passed to the session, so don't retype it. |
| Active | You chat with Claude in the DM. The first reply answers the message that woke it. |
| Back to idle | Send `/sleep` and the bot says goodbye and ends the session within a few seconds. The daemon also ends it on a timeout or a stuck prompt, and notices when it exits on its own. |

The next DM resumes the same conversation. If that conversation no longer exists (Claude Code deletes old transcripts, after 30 days by default) or cannot be resumed, the bot starts a fresh one.

The daemon also DMs you when it starts, when it updates itself, and when a session [needs attention](#messages-the-bot-sends-you).

## Settings: `bots.json`

Settings live in `~/.claude/discord-sentinel/bots.json`. Change them with `/configure`. The daemon picks up edits without a restart. `timeout_hours`, `idle_timeout_minutes` and `auto_recover_rate_limit` apply to a running session as soon as the file is saved; `model`, `effort`, `permission_mode`, `project` and `approval_channel` apply from the bot's next session.

```json
{
  "_config": { "owner_id": "123456789012345678", "default_project": "/home/me/code" },
  "agent-1": { "token": "<token>", "label": "Agent 1", "project": "/home/me/code/app" }
}
```

Bot names (the keys, such as `agent-1`) start with a letter or digit, contain only letters, digits, `-` and `_`, and are at most 64 characters.

| Key | Type | Default | What it does |
|---|---|---|---|
| `_config.owner_id` | string | empty | Your Discord user ID; while it is empty, every DM is ignored. |
| `_config.default_project` | string | `~/Documents` | Project folder for bots without their own `project`. |
| `token` | string | required | The bot's Discord token. |
| `label` | string | required | Display name used in the daemon's messages; `/add-bot` sets it to the bot name. |
| `project` | string | `_config.default_project` | Folder the bot's sessions work in. |
| `model` | string | your Claude Code default | Passed to `claude --model`. |
| `effort` | string | your Claude Code default | Passed to `claude --effort`: `low`, `medium`, `high`, `xhigh` or `max`. |
| `permission_mode` | string | `bypass` | `bypass`, `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan`; see [Permissions](#permissions-and-security). An unrecognised value is treated as `manual`. |
| `idle_timeout_minutes` | number | `0` (off) | Ends the session after this many minutes with no activity. |
| `timeout_hours` | number | `0` (off) | Ends the session this many hours after it started, busy or not. |
| `approval_channel` | string | unset (off) | ID of your DM channel with the bot; turns on the [approval hook](#approval-hook). |
| `auto_recover_rate_limit` | boolean | `true` | Ends a session stuck on the usage-limit prompt and tells you. |

The daemon adds the current `owner_id` to each bot's allowlist (`access.json`) and removes the previous one when it changes.

## Commands

Run these inside Claude Code.

| Command | What it does |
|---|---|
| `/install` | Set up the daemon and your owner ID. |
| `/add-bot [name] [token]` | Register a bot, its personality and approval hook. |
| `/remove-bot <name>` | Unregister a bot and end its session. |
| `/bots` | Table of bots: status, session and settings. |
| `/configure` | Show and change settings and personalities. |
| `/sentinel start\|stop\|status\|logs` | Manage the daemon. |
| `/doctor [--online]` | Check the install and explain problems; `--online` also validates tokens with Discord. |
| `/update` | Update the plugin and the daemon. |

`/sleep` is different: send it **to the bot in Discord** to end its session.

## Permissions and security

- **Only you can wake a bot.** DMs from anyone other than `owner_id` are ignored, as are server channels and other bots. During a session, the Discord channel plugin's allowlist, created with only your ID, decides who can talk to it.
- **The default is full access.** `permission_mode` defaults to `bypass`, which runs Claude Code with `--dangerously-skip-permissions`: a bot can do anything your account can do, in that project and beyond it. Protect your Discord account accordingly.
- **Other modes ask you.** With `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan`, the session runs in that Claude Code permission mode, and permission prompts reach your DM as **Allow / Deny** buttons through the official Discord channel plugin. This needs Claude Code 2.1.234 or later.
- **Tokens** are stored in `bots.json` (mode 0600) and copied into each bot's channel `.env` and spawn script, readable only by you. The daemon redacts them from its logs.
- **Nothing secret on command lines.** The text of your DMs and your bot tokens are never passed on a command line, where other users of the machine could read them (the `add-bot` script still accepts a token as an argument if you type it that way yourself). A token you paste into the chat is part of that conversation's transcript.
- **No global hooks.** The plugin attaches hooks only to the sessions the daemon starts. It runs nothing in your other Claude Code sessions.

### Approval hook

Setting `approval_channel` makes risky actions wait for your 👍 or 👎 reaction in Discord: shell commands matching keywords such as `git push`, `rm -rf`, `force` or `delete from`, and writes or edits to files such as `.env`, credentials, settings or SSH files. With no answer in 120 seconds, or if Discord cannot be reached, the action is blocked.

It is a **tripwire for `bypass` mode, not a sandbox**: it matches text, and a command written another way gets through. For real control, use another `permission_mode`.

To find the channel ID, enable Developer Mode, right-click your DM with the bot and copy its ID.

## When a bot is silent

**Run `/doctor` first.** Add `--online` to check the bot tokens.

| Symptom | Check |
|---|---|
| Online but ignores your DM | `_config.owner_id` is your ID; **Message Content Intent** is enabled; you share a server with the bot. |
| Offline | `/sentinel status`, then `/sentinel start`. |
| Woke up but never answers | Look at the session (below). |
| Approval hook never asks | `approval_channel` is set; it applies from the next session. |

### Messages the bot sends you

| The message says | What to do |
|---|---|
| Blocked by the workspace-trust prompt | [Trust the folder](#trusting-the-project-folder), then DM the bot again. |
| Authentication failure (session ended) | DM again. If it repeats, run `claude` in a terminal and log in. |
| Stuck on the usage-limit prompt (session ended) | DM after the limit resets; the conversation resumes. |
| A turn failed because of the usage limit (session still up) | DM again after the limit resets. |
| Billing error | Check your plan or API credits. |
| Model not found | Fix `model` in `/configure`; it applies from the next session. |
| Started 2 minutes ago but not ready | Look at the session; it may be waiting on a prompt. |
| Could not install dependencies for an update | Run `/doctor`; the previous version keeps running. |

### Look at a session

```bash
screen -r claude-agent-1    # claude-<bot>
```

Detach with **Ctrl-A** then **D**. This leaves the session running.

### Logs and files

Use `/sentinel logs`. Everything is under `~/.claude/discord-sentinel/` unless noted.

| What | Where |
|---|---|
| Settings and tokens | `bots.json` |
| Personalities | `personalities/<bot>.md` |
| Logs (daily daemon logs are deleted after 30 days; `hook.log` and the service's stdout/stderr files are not) | `logs/` |
| Daemon state | `status.json` |
| Per-bot session state | `run/<bot>/`, `locks/` |
| Channel config | `~/.claude/channels/discord-<bot>/` |
| Service (macOS) | `~/Library/LaunchAgents/com.claude.discord-sentinel.plist` |
| Service (Linux) | `~/.config/systemd/user/claude-discord-sentinel.service` |

## Trusting the project folder

Claude Code asks you to trust a folder before working in it, even in `bypass` mode, and a bot cannot answer that prompt. Do one of these:

- Put the bot's project inside a folder you already use with Claude Code; a new subfolder of a trusted folder is not prompted.
- Run `claude` in the project folder once and accept the prompt.

If a bot hits the prompt anyway, the daemon ends the session and DMs you.

## Updating

```
/update
```

It refreshes the plugin, waits for the daemon to update itself from it (about a minute), reinstalls the daemon only if that does not happen, and runs the doctor. Restart Claude Code afterwards to load new commands. Your bots and personalities are kept.

The daemon also updates itself whenever it finds a newer installed version of the plugin.

## Upgrading from 1.x

Update the plugin, restart Claude Code, then run `/update`:

```bash
claude plugin marketplace update discord-sentinel
claude plugin update discord-sentinel@discord-sentinel
```

Run `/doctor` afterwards. If it reports a token in a log file, reset that bot's token in the Developer Portal, save the new one in `bots.json`, and delete the file.

What changes:

- The DM that wakes a bot is answered, so you no longer retype it.
- Each bot's first session after the upgrade continues the newest conversation in its project folder, as before. From then on, each bot resumes its own.
- The plugin no longer installs global hooks.
- `sentinel-lock.sh` and the SessionStart hook are gone. Starting a bot session by hand, outside the daemon, is no longer supported.
- `/sleep` still works.
- Daily daemon logs older than 30 days are deleted.

See the [changelog](CHANGELOG.md) for everything else.

## Uninstall

```bash
~/.claude/discord-sentinel/uninstall                      # service, daemon and running sessions
claude plugin uninstall discord-sentinel
claude plugin marketplace remove discord-sentinel
```

Your bot data is kept. To delete it too, including stored tokens:

```bash
rm -rf ~/.claude/discord-sentinel
rm -rf ~/.claude/channels/discord-*
```

## Contributing

Changes go through pull requests and need one approving review. Run the tests from `plugins/discord-sentinel`:

```bash
bun install --frozen-lockfile
SENTINEL_DIR=$(mktemp -d) bun test
```

## License

[MIT](LICENSE)
