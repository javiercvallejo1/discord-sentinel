# Discord Sentinel

Run Claude Code sessions from Discord DMs. A background daemon keeps your bots online; a DM to an idle bot starts a Claude Code session in that bot's project, and the session answers you. No Claude process runs until your DM arrives or a note for the bot is due. Scripts, your other sessions and the bots themselves can leave such notes, and a bot can work with your other Claude Code sessions.

```bash
claude plugin marketplace add javiercvallejo1/discord-sentinel
claude plugin install discord-sentinel
```

Then run `/install` and `/add-bot` inside Claude Code. `/install` also installs the required `remember` plugin, which is what lets a bot keep what matters between conversations.

> By default a bot runs with `--dangerously-skip-permissions`. Read [Permissions and security](https://github.com/javiercvallejo1/discord-sentinel/blob/main/docs/security.md) before adding one.

**[Full documentation](https://github.com/javiercvallejo1/discord-sentinel#documentation)**: quickstart, settings, commands, security, troubleshooting and upgrading from 1.x.

License: MIT
