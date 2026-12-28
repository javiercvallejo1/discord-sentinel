# Discord Sentinel

A [Claude Code](https://claude.ai/code) plugin that lets you run Claude Code sessions from Discord DMs.

A small background daemon keeps your bots online. When you DM a sleeping bot, it starts a Claude Code session in that bot's project folder, and the session answers you in the same chat. While a bot sleeps, it uses no Claude.

- **A bot per job.** Each has its own project folder, personality, model and permissions.
- **Conversations go on.** Your next DM continues where you left off, until you send `/new`.
- **Bots can write first.** A [note](docs/notes.md) wakes a bot for a reminder, a daily brief or a finished build.
- **Bots work with your other sessions.** An awake bot can [ask them things and pass things on](docs/other-sessions.md).

> [!WARNING]
> By default a bot runs with `--dangerously-skip-permissions`: it can do anything your account can do. Read [Permissions and security](docs/security.md) before you add one.

## Quickstart

You need macOS or Linux with systemd (on Windows, use WSL2), the Claude Code CLI logged in with a claude.ai or Console account, [Bun](https://bun.sh), `jq`, `screen` and `curl`.

**1. Create a Discord bot** in the [Developer Portal](https://discord.com/developers/applications), one application per bot.

- **Bot** tab: reset the token and copy it, and turn on **Message Content Intent**. Without it the bot looks online but never answers.
- **OAuth2 URL Generator**: scope `bot`, with `Send Messages`, `Read Message History` and `Add Reactions`. Open the URL and add the bot to a server you are in; you can only DM a bot you share a server with.

**2. Install the plugin**

```bash
claude plugin marketplace add javiercvallejo1/discord-sentinel
claude plugin install discord-sentinel
```

Then run `/install` inside Claude Code. It sets up the daemon as a service and installs two plugins it needs: the Discord channel plugin and [remember](https://github.com/Digital-Process-Tools/claude-remember), which gives bots their memory. It asks for your Discord user ID: [where to find it](docs/setup.md#3-install).

**3. Add the bot and DM it**

```
/add-bot agent-1
```

Choose a project folder you have already used with Claude Code: a bot cannot answer the prompt that asks whether to trust a folder.

Every step in detail: [Setup](docs/setup.md). If a bot stays silent, run `/doctor`.

## Commands

Send these to a bot in Discord. Anything else you send is a normal message.

| Command | What it does |
|---|---|
| `/sleep` | End the session. |
| `/new` | Start a new conversation. |
| `/continue` | Pick up the most recent other conversation in the project. |
| `/project <name>` | Switch to another of the bot's projects. |
| `/model <name>`, `/effort <level>` | Change the model or the effort. |
| `/compact` | Compact the conversation. |
| `/goal <text>` | Keep the bot working until the goal is met. |
| `/sessions`, `/take <n>`, `/back` | See your own open sessions, answer one through the bot, and return. |
| `/usage` | Show the tokens each bot used. |
| `/update` | Install the newest version. |
| `/status` | Show what the bot is doing. |
| `/notes` | List the notes waiting for the bot. |
| `/help` | List these commands. |

Run these inside Claude Code: `/install`, `/add-bot`, `/remove-bot`, `/bots`, `/configure`, `/sentinel`, `/doctor`, `/update` and `/discord-sentinel:tell`. [All commands](docs/using-a-bot.md).

## Documentation

| Page | What is in it |
|---|---|
| [Setup](docs/setup.md) | Requirements per system, the Discord bot, the install wizard |
| [Using a bot](docs/using-a-bot.md) | Every command, how a session starts and ends, replying to a message |
| [Notes](docs/notes.md) | Reminders, daily briefs, and messages from scripts |
| [Other sessions](docs/other-sessions.md) | Bots and your other Claude Code sessions |
| [Settings](docs/settings.md) | `bots.json`, limiting a bot's plugins, several projects for one bot |
| [Permissions and security](docs/security.md) | Who can wake a bot, permission modes, the approval hook, trusted folders |
| [Troubleshooting](docs/troubleshooting.md) | A silent bot, what each message means, logs and files |
| [Updating and removing](docs/updating.md) | `/update`, upgrade notes, uninstall, a second install |

What changed in each version is in the [changelog](CHANGELOG.md).

## Contributing

Pull requests go to the `dev` branch. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and rules.

## License

[MIT](LICENSE)
