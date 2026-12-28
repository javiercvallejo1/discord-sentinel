# Settings: `bots.json`

Settings live in `~/.claude/discord-sentinel/bots.json`. Change them with `/configure`. The daemon picks up edits without a restart. `timeout_hours`, `idle_timeout_minutes` and `auto_recover_rate_limit` apply to a running session as soon as the file is saved; `model`, `effort`, `permission_mode`, `project`, `approval_channel`, `plugins`, `new_conversation_after_hours`, `projects` and `session_messages` apply from the bot's next session (a sleeping bot sees a changed `projects` at once).

```json
{
  "_config": { "owner_id": "123456789012345678", "default_project": "/home/me/code" },
  "agent-1": { "token": "<token>", "label": "Agent 1", "project": "/home/me/code/app" }
}
```

Bot names (the keys, such as `agent-1`) start with a letter or digit, contain only letters, digits, `-` and `_`, and are at most 64 characters.

| Key | Type | Default | What it does |
|---|---|---|---|
| `_config.owner_id` | string | empty | Your Discord user ID, in quotes; while it is empty or not a string, every DM is ignored. |
| `_config.default_project` | string | `~/Documents` | Project folder for bots without their own `project`. |
| `_config.check_updates` | boolean | `true` | `false` turns off the daily look for a newer version of the plugin, which tells you in a DM once per version. `/update` still works. |
| `token` | string | required | The bot's Discord token. |
| `label` | string | required | Display name used in the daemon's messages; `/add-bot` sets it to the bot name. |
| `project` | string | `_config.default_project` | Folder the bot's sessions work in. |
| `model` | string | your Claude Code default | Passed to `claude --model`. |
| `effort` | string | your Claude Code default | Passed to `claude --effort`: `low`, `medium`, `high`, `xhigh` or `max`. |
| `permission_mode` | string | `bypass` | `bypass`, `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan`; see [Permissions](security.md). An unrecognised value is treated as `manual`. |
| `idle_timeout_minutes` | number | `0` (off) | Ends the session this many minutes after a turn ends with nothing still running, if nothing else happens. |
| `timeout_hours` | number | `0` (off) | Ends the session this many hours after it started, busy or not. |
| `approval_channel` | string | unset (off) | ID of your DM channel with the bot; turns on the [approval hook](security.md#approval-hook). |
| `auto_recover_rate_limit` | boolean | `true` | Ends a session stuck on the usage-limit prompt and tells you. See the limit below. |
| `plugins` | array of strings | absent (every plugin) | The plugins this bot's sessions keep, besides the Discord channel plugin and `remember`. `[]` keeps only those two. A value that is not a list of text entries is ignored. See [Limiting a bot's plugins](#limiting-a-bots-plugins). |
| `projects` | object (name to absolute folder) | absent | More project folders the bot can switch between with `/project`, each with its own conversation. Names are lowercase letters, digits, `-` and `_` (up to 32, starting with a letter or digit); `default` is reserved for the bot's own `project`. See [One bot, several projects](#one-bot-several-projects). |
| `new_conversation_after_hours` | number above 0 | unset (never) | A wake starts a new conversation when the saved one was last written more than this many hours ago; a conversation you have just chosen with `/continue` is resumed however old it is. Text such as `"8"` is ignored. See [Commands you can send a bot](using-a-bot.md#commands-you-can-send-a-bot). |
| `session_messages` | `"accept"` or `"refuse"` | unset | Whether the bot's sessions take messages from your other Claude Code sessions. Unset leaves Claude Code's own default, under which some of them wait where nobody sees them. See [Working with your other sessions](other-sessions.md). |

The daemon adds the current `owner_id` to each bot's allowlist (`access.json`) and removes the previous one when it changes or is cleared.

The usage-limit recovery needs the prompt on screen at two consecutive checks. A session waiting for input is then ended only if its last turn failed on the usage limit, never after a clean turn. A session in the middle of a turn is ended only if nothing was written to its transcript between the two checks; there, one long, silent tool call that happens to show the prompt's two phrases can still be ended. `auto_recover_rate_limit: false` turns the recovery off.

## Limiting a bot's plugins

By default a bot's session loads every plugin you have installed, with their hooks, as your own sessions do. The `plugins` key limits that for one bot:

| `plugins` | Plugins the bot's sessions keep |
|---|---|
| absent | Every plugin, as before. |
| `[]` | Only the Discord channel plugin and `remember`. |
| `["context7"]` | Discord, `remember`, and every installed plugin named `context7`. |
| `["context7@claude-plugins-official"]` | Discord, `remember`, and exactly that plugin. |

Each entry is a full id (`name@marketplace`) or a bare `name`, which matches every installed plugin with that name. Matching is exact and case sensitive. The Discord channel plugin and `remember` are always kept, whatever the list says: exactly `discord@claude-plugins-official` and `remember@claude-plugins-official`, so a plugin named `remember` from another marketplace is kept only when the list names it. An entry that matches no installed plugin is ignored, and `/doctor` warns about it. If `plugins` is not a list whose entries are all text, the whole setting is ignored and the bot is not limited: the daemon logs it and `/doctor` warns. A plugin you install later is left out of that bot until you add it to the list.

What to know before you use it:

- Plugins left out do not load in that bot's sessions, so **their hooks stop running there**. Nothing is uninstalled, and your own sessions are not affected.
- Discord and `remember` are always kept. `remember` stores memory per folder, and git worktrees of one repository share that repository's memory. So each project of a bot has its own memory unless two projects are worktrees of the same repository, and bots that share a folder (or worktrees of one repository) share one.
- The change applies from the bot's next session, and `/configure` lists the installed plugins to choose from.
- If the list of installed plugins cannot be read, the bot is not limited at all; the daemon logs it and `/doctor` warns.

## One bot, several projects

A bot works in the folder of its `project`. If you use one Discord chat for several codebases, give the bot more folders in `projects` and switch between them with `/project`, instead of registering a bot for each:

```json
"agent-1": {
  "token": "<token>", "label": "Agent 1", "project": "/home/me/code/app",
  "projects": { "docs": "/home/me/code/docs", "api": "/home/me/code/api" }
}
```

- **`default` is the bot's own `project`** (or `_config.default_project`). Send `/project docs` to move to `docs`, `/project default` to move back, `/project` to see the list. An entry called `default` in `projects` is ignored.
- **Each project keeps its own conversation.** Switching puts the current project's conversation aside and brings the other one back when you return. `/new`, `/continue` and `new_conversation_after_hours` apply to the project the bot works in at that moment.
- **A project's first conversation always starts new.** It does not pick up conversations you had in that folder yourself unless you send `/continue`.
- **The bot works in one project at a time.** A switch ends the session if one is running. For real parallel work, keep one bot per project.
- **The folder must exist and be trusted.** The bot never creates a project's folder. A project whose folder does not exist is not offered to an awake bot until the folder exists at the bot's next session. A switch to a missing folder is refused and the bot stays where it was, whichever way you ask for it. If the folder of the project the bot works in disappears, a message to the sleeping bot is answered with a notice and the bot stays asleep until you restore the folder or send `/project default` (that switch works even if the main folder is missing: it is created again at the next wake, as before). Trust each folder as described in [Trusting the project folder](security.md#trusting-the-project-folder).
- **Names and mistakes.** A name that does not fit the rule, or a value that is not an absolute path, is ignored, and `/doctor` warns about it. If you remove the project the bot is working in from `projects`, the sleeping bot goes back to `default` and tells you; its conversation there is kept, and you get back to it by adding the project again and sending `/project <name>`.

`/configure` adds, changes and removes projects, and `/bots` shows each bot's current project.
