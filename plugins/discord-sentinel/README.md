# Discord Sentinel

Run Claude Code sessions from Discord DMs. A background daemon keeps your bots online; a DM to an idle bot starts a Claude Code session in that bot's project, and the session answers you. No Claude process runs until your DM arrives.

```bash
claude plugin marketplace add javiercvallejo1/discord-sentinel
claude plugin install discord-sentinel
```

Then run `/install` and `/add-bot` inside Claude Code.

> By default a bot runs with `--dangerously-skip-permissions`. Read [Permissions and security](../../README.md#permissions-and-security) before adding one.

**[Full documentation](../../README.md)**: [quickstart](../../README.md#quickstart) · [settings](../../README.md#settings-botsjson) · [commands](../../README.md#commands) · [when a bot is silent](../../README.md#when-a-bot-is-silent) · [upgrading from 1.x](../../README.md#upgrading-from-1x)

License: [MIT](../../LICENSE)
