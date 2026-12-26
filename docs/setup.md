# Setup in detail

## 1. Prerequisites

- macOS, or Linux with systemd user services (Ubuntu, Debian, Fedora, Arch, etc.). On Windows, see [below](#windows).
- [Claude Code](https://claude.ai/code) CLI, logged in with a claude.ai or Console account. Bots receive messages through Claude Code channels, which are a research preview and need that login.
- [Bun](https://bun.sh): `curl -fsSL https://bun.sh/install | bash`
- `jq`, `screen` and `curl`:

| System | Command |
|---|---|
| macOS | `brew install jq screen` |
| Ubuntu / Debian | `sudo apt install jq screen curl` |
| Fedora / RHEL | `sudo dnf install jq screen curl` |
| Arch | `sudo pacman -S jq screen curl` |

### Windows

Native Windows needs [Git for Windows](https://git-scm.com) (Git Bash), Bun 1.5 or later and `jq`. `screen` is not needed.

```powershell
winget install Git.Git Oven-sh.Bun jqlang.jq
```

Open a new terminal afterwards, so that Claude Code finds them. Then follow the steps below as on any other system; the commands are for Git Bash.

- Each awake bot has a console window. You can watch and type there; closing the window ends the session. While you type, and for a minute after, the sentinel types nothing there.
- The service starts when you sign in to Windows, not when the computer starts. It has no window. `/sentinel` starts, stops and shows it.
- Or use [WSL2](https://learn.microsoft.com/en-us/windows/wsl/install) and follow the Linux instructions inside it. Register each bot in only one of the two.

## 2. Create a Discord bot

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

## 3. Install

```bash
claude plugin marketplace add javiercvallejo1/discord-sentinel
claude plugin install discord-sentinel
```

Then, inside a Claude Code session:

```
/install
```

The wizard checks prerequisites, installs the daemon to `~/.claude/discord-sentinel/`, registers it as a service (launchd on macOS, a systemd user unit on Linux), installs the official Discord channel plugin, and asks for your Discord user ID and a default project folder. It also installs the required [remember](https://github.com/Digital-Process-Tools/claude-remember) plugin, which is what lets bots keep what matters between conversations; `/doctor` fails without it.

To find your user ID: in Discord, enable **User Settings** > **Advanced** > **Developer Mode**, then right-click your own name and choose **Copy User ID**.

## 4. Add a bot and DM it

```
/add-bot agent-1
```

You paste the bot's token when asked, choose a [trusted project folder](security.md#trusting-the-project-folder), describe the bot's personality, and optionally enable the approval hook. Then DM the bot. It wakes up and answers that message.
