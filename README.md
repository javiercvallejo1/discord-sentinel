# Discord Sentinel

A [Claude Code](https://claude.ai/code) plugin that lets you run Claude Code sessions from Discord DMs. A small background daemon keeps your bots online; when you DM an idle bot, it starts a Claude Code session in that bot's project folder, and that session answers you in the same chat. Each bot has its own project, personality and settings. While a bot is idle it uses no Claude: no Claude process runs until your DM arrives or a [note](#notes-and-follow-ups) for it is due.

- [Quickstart](#quickstart)
- [How a session lives](#how-a-session-lives)
- [Settings](#settings-botsjson)
- [Commands](#commands)
- [Commands you can send a bot](#commands-you-can-send-a-bot)
- [Replying to an earlier message](#replying-to-an-earlier-message)
- [Notes and follow-ups](#notes-and-follow-ups)
- [Working with your other sessions](#working-with-your-other-sessions)
- [Limiting a bot's plugins](#limiting-a-bots-plugins)
- [One bot, several projects](#one-bot-several-projects)
- [Permissions and security](#permissions-and-security)
- [When a bot is silent](#when-a-bot-is-silent)
- [Trusting the project folder](#trusting-the-project-folder)
- [Updating](#updating)
- [Upgrading from 1.x](#upgrading-from-1x)
- [Upgrading from 2.0](#upgrading-from-20)
- [Uninstall](#uninstall)
- [A second install](#a-second-install)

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

The wizard checks prerequisites, installs the daemon to `~/.claude/discord-sentinel/`, registers it as a service (launchd on macOS, a systemd user unit on Linux), installs the official Discord channel plugin, and asks for your Discord user ID and a default project folder. It also installs the required [remember](https://github.com/Digital-Process-Tools/claude-remember) plugin, which is what lets bots keep what matters between conversations; `/doctor` fails without it.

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
    Idle --> Waking: owner DM or a due note
    Waking --> Active: session reports ready
    Waking --> Idle: launch fails, session exits or trust prompt
    Active --> Idle: /sleep, /new, /continue, timeout, a due note, session exit, usage-limit prompt, authentication or account failure
```

| State | What you see |
|---|---|
| Idle | The bot shows an idle status, "Watching Idle — *project* — DM to start", with the project's name for a named project and the folder name for `default`. |
| Waking | The bot replies that it is waking, then connects as the Claude session. Your message is passed to the session, so don't retype it. |
| Active | You chat with Claude in the DM. The first reply answers the message that woke it. |
| Back to idle | Send `/sleep` and the bot says goodbye and ends the session within a few seconds (`/new` and `/continue` can end it too; see [Commands you can send a bot](#commands-you-can-send-a-bot)). The daemon also ends it on an idle or hard timeout or a problem it cannot recover from, and notices when it exits on its own. |

A [note](#notes-and-follow-ups) that is due wakes a bot too. Then the bot writes to you first.

**A wake is not lost silently.** If the session exits before answering, the bot tells you. If you DM again within 15 seconds of the previous wake, it asks you to resend in a moment. Every failed turn is reported (repeats in quick succession are held back).

The next DM resumes the same conversation, unless you started a new one with `/new`, chose another with `/continue`, it is older than `new_conversation_after_hours`, or it was made in another project folder than the one the bot works in now. If that conversation no longer exists (Claude Code deletes old transcripts, after 30 days by default), the bot starts a fresh one. If it cannot be resumed, the bot retries fresh once with the same message, and keeps the earlier conversation for next time if that fails too. When a conversation is replaced, the sentinel does not delete it: it stays on disk until Claude Code's own cleanup removes it.

**The first wake joins what is there.** A bot's first wake in the folder of its own `project` continues the newest conversation in that folder, which may be a session you have open in a terminal. This is intended: the bot joins that work. Send `/continue` to do it again later, on purpose, or `/new` to give the bot a conversation of its own. Two running sessions on one conversation each keep their own memory of it from the moment the second one starts. (A [named project](#one-bot-several-projects)'s first conversation always starts new.)

The daemon also DMs you when it starts, when it updates itself, and when a session [needs attention](#messages-the-bot-sends-you).

## Settings: `bots.json`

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
| `token` | string | required | The bot's Discord token. |
| `label` | string | required | Display name used in the daemon's messages; `/add-bot` sets it to the bot name. |
| `project` | string | `_config.default_project` | Folder the bot's sessions work in. |
| `model` | string | your Claude Code default | Passed to `claude --model`. |
| `effort` | string | your Claude Code default | Passed to `claude --effort`: `low`, `medium`, `high`, `xhigh` or `max`. |
| `permission_mode` | string | `bypass` | `bypass`, `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan`; see [Permissions](#permissions-and-security). An unrecognised value is treated as `manual`. |
| `idle_timeout_minutes` | number | `0` (off) | Ends the session this many minutes after a turn ends with nothing still running, if nothing else happens. |
| `timeout_hours` | number | `0` (off) | Ends the session this many hours after it started, busy or not. |
| `approval_channel` | string | unset (off) | ID of your DM channel with the bot; turns on the [approval hook](#approval-hook). |
| `auto_recover_rate_limit` | boolean | `true` | Ends a session stuck on the usage-limit prompt and tells you. See the limit below. |
| `plugins` | array of strings | absent (every plugin) | The plugins this bot's sessions keep, besides the Discord channel plugin and `remember`. `[]` keeps only those two. A value that is not a list of text entries is ignored. See [Limiting a bot's plugins](#limiting-a-bots-plugins). |
| `projects` | object (name to absolute folder) | absent | More project folders the bot can switch between with `/project`, each with its own conversation. Names are lowercase letters, digits, `-` and `_` (up to 32, starting with a letter or digit); `default` is reserved for the bot's own `project`. See [One bot, several projects](#one-bot-several-projects). |
| `new_conversation_after_hours` | number above 0 | unset (never) | A wake starts a new conversation when the saved one was last written more than this many hours ago; a conversation you have just chosen with `/continue` is resumed however old it is. Text such as `"8"` is ignored. See [Commands you can send a bot](#commands-you-can-send-a-bot). |
| `session_messages` | `"accept"` or `"refuse"` | unset | Whether the bot's sessions take messages from your other Claude Code sessions. Unset leaves Claude Code's own default, under which some of them wait where nobody sees them. See [Working with your other sessions](#working-with-your-other-sessions). |

The daemon adds the current `owner_id` to each bot's allowlist (`access.json`) and removes the previous one when it changes or is cleared.

The usage-limit recovery needs the prompt on screen at two consecutive checks. A session waiting for input is then ended only if its last turn failed on the usage limit, never after a clean turn. A session in the middle of a turn is ended only if nothing was written to its transcript between the two checks; there, one long, silent tool call that happens to show the prompt's two phrases can still be ended. `auto_recover_rate_limit: false` turns the recovery off.

## Commands

Run these inside Claude Code.

| Command | What it does |
|---|---|
| `/install` | Set up the daemon and your owner ID. |
| `/add-bot [name]` | Register a bot, its personality and approval hook. |
| `/remove-bot <name>` | Unregister a bot and end its session. |
| `/bots` | Table of bots: status, session, current project, conversation, kept plugins and settings. |
| `/configure` | Show and change settings (including `plugins`, `new_conversation_after_hours` and `projects`) and personalities, or replace a bot's token. |
| `/sentinel start\|stop\|status\|logs` | Manage the daemon. |
| `/doctor [--online]` | Check the install and explain problems; `--online` also validates tokens with Discord. |
| `/update` | Update the plugin, the daemon and, if needed, the service unit. |
| `/discord-sentinel:tell <bot> <text>` | Leave a [note](#notes-and-follow-ups) for a bot, due now. |

## Commands you can send a bot

`/sleep`, `/new`, `/continue`, `/project`, `/notes`, `/model`, `/effort`, `/status`, `/help`, `/compact` and `/goal` are different from the commands above: send them **to the bot in Discord**, as the owner. Anything else you send, including other messages that start with `/`, is a normal message and wakes the bot.

| You send | Bot awake | Bot asleep |
|---|---|---|
| `/sleep` | The bot says goodbye and the session ends within a few seconds. | The bot answers that it is already asleep. No session starts. |
| `/new` | The bot replies with one line and the session ends. Once the bot is back to idle, it tells you that your next message starts a new conversation; that holds even if the daemon restarts in between. Only the command does this: if you ask in words, the bot tells you to send `/new`. | The bot tells you at once that your next message starts a new conversation. No session starts. |
| `/new some text` | The bot says that your next message starts a new conversation and asks you to send the text again, and the session ends. | Starts a new conversation with `some text` as its first message, like any other wake. Sent within 15 seconds of the previous wake, it is answered with a request to resend, and nothing is reset. |
| `/continue` | The bot replies with one line and the session ends; once it is back to idle it tells you which conversation your next message picks up. If there is no other conversation, the session is not ended and you get a notice instead. Only the command does this: if you ask in words, the bot tells you to send `/continue`. | The bot switches conversation at once and tells you, or tells you that it found no other one. No session starts. |
| `/continue some text` | The bot says that your next message picks up the other conversation and asks you to send the text again. The session ends, or stays if there is no other conversation, as for `/continue`. | Switches conversation, then wakes the bot with `some text`, like any other wake. If it cannot switch, you are told and the bot is not woken. Sent within 15 seconds of the previous wake, it is answered with a request to resend, and nothing is changed. |
| `/notes` | The bot replies with its pending notes. The session goes on. | The bot lists its pending notes. No session starts. |
| `/notes clear` | The bot cancels all its pending notes and confirms. The session goes on. | Cancels all pending notes and says how many. No session starts. |
| `/model`, `/effort` | The daemon says what the bot uses and which values it takes. The session goes on. | The same. No session starts. |
| `/model sonnet`, `/effort high` | The daemon saves the value in `bots.json` at once. When the turn is over and nothing is pending, it ends the session and tells you; your next message uses the value in the same conversation. With background work pending, or no idle moment in 10 minutes, it tells you that the value applies when the session next starts. | Saves the value and tells you. No session starts. |
| `/status` | The daemon answers with what the bot is doing, its project, model and effort, context size, last compaction, an active goal and pending notes. The session goes on. | The same, for a sleeping bot. No session starts. |
| `/compact` | Once the current turn is over, the sentinel types `/compact` into the session and tells you the size before and after, such as `117k → 35k`. It takes no words. Until the compaction shows, the session is not ended for idleness, age, a note or a new setting. | The bot answers that it is asleep and nothing is done: Claude Code compacts long conversations by itself. No session starts. |
| `/goal some text` | Once the current turn is over, the sentinel sets the goal in the session and tells you. Claude Code then keeps the bot working until the goal is met, and the bot tells you the result. At most about 400 characters, on one line (emoji and other wide characters count twice). | Wakes the bot with `some text` as its message, then sets the goal. |
| `/goal` | The daemon answers with the goal, its state and the last check, or says there is none. Nothing is typed. | The same. No session starts. |
| `/goal clear` (also `stop`, `off`, `reset`, `none`, `cancel`) | Typed at once, also in the middle of a turn; the bot confirms when the goal is gone. | With an active goal, the bot says that it carries on at the next message, so send `/goal clear` then. No session starts. |
| `/help` | The daemon lists the commands a bot takes (`/project` only for a bot with projects). The session goes on. | The same list. No session starts. |

A sleeping bot answers any other text after `/notes` with the list too, without waking. See [Notes and follow-ups](#notes-and-follow-ups).

`/continue` picks the most recently used conversation in the folder of the bot's current project, other than the one the bot has now. That can be one you had in a terminal there, or one of another bot that shares the folder. Sent right after `/new`, it goes back to the most recent conversation there. The age limit of `new_conversation_after_hours` does not apply to the wake that picks up the chosen conversation. Only the command with its slash does this: the plain word, as in "continue" or "continue with the deploy", is an ordinary message, and the bot carries on with what it was doing.

For an awake bot `/compact` and `/goal` need `jq` too. Only one of them at a time is on its way: a newer one replaces one not yet typed, and is refused while a typed one has not taken effect (except `/goal clear`). If it cannot be typed, or nothing shows that it took effect, within 10 minutes, or the session ends first, you are told. A goal outlives its session: the next message to the conversation carries it on.

`/model`, `/effort`, `/status` and `/help` are answered by the sentinel itself, not by the model. A model is `fable`, `opus`, `sonnet`, `haiku` or `opusplan` (each but `opusplan` also with `[1m]`), or a full `claude-…` id; an effort level is `low`, `medium`, `high`, `xhigh` or `max`; `default` removes the bot's setting. For an awake bot this needs `jq`: without it the message reaches the model like any other. `/status` leaves out what is not known.

`/project` is for bots with [several projects](#one-bot-several-projects); `/projects` works the same.

| You send | Bot awake | Bot asleep |
|---|---|---|
| `/project` | The bot answers from its list of projects and does nothing else. | The bot lists its projects and says which one it works in (a bot with no `projects` says it has one folder). No session starts. |
| `/project docs` | The bot replies with one line and the session ends; once it is back to idle it tells you which project it now works in. Only the command does this: if you ask in words, the bot tells you to send `/project docs`. If the switch cannot be done after all (the folder disappeared, or the project was removed from `projects` meanwhile), the session is not ended and you get a notice instead. | The bot switches at once and tells you, also when it is already in that project. No session starts. The name is not case sensitive, and an unknown name is answered with the list. |
| `/project docs some text` | The bot says that your next message goes to that project and asks you to send the text again, and the session ends. | Switches, then wakes the bot in that project with `some text` as its first message. Sent within 15 seconds of the previous wake, it is answered with a request to resend, and nothing is switched. If the switch fails, you are told and the bot is not woken. |

The previous conversation is kept on disk and the bot's memory files are untouched.

**Why start new conversations.** A bot resumes its saved conversation on every wake, and that conversation grows with every wake: each one re-attaches the whole conversation's context before your message is read, so a long-lived conversation costs more to wake than a new one. Send `/new` when a topic is finished, or set `new_conversation_after_hours` so that a conversation that has been quiet for that long is replaced at the next wake by itself. Limiting a bot's plugins trims the start-up of a session, but does not stop the growth.

## Replying to an earlier message

Use Discord's **Reply** on any earlier message in the DM, and the bot sees the message you replied to along with yours. It works whether the bot is asleep or awake, and however old that message is. The bot gets who wrote it, when, its text and how many attachments it had:

```
in reply to: message <messageId> from <author> sent <ts>
replied-to attachments: <n> (use download_attachment with this chat_id and that message id)
replied-to message:
> <first line of the message>
> <second line>
=== END OF REPLIED-TO MESSAGE ===
```

Each line of the earlier message is quoted with `> `, so that nothing inside it can look like the lines around it.

- The bot's own messages are marked `(you, this bot)` after the author.
- The attachments line is there only when the message had some; the bot can download them.
- A message without text shows as `> (no text)`, and text longer than 4000 characters is cut there.
- If the message was deleted, the bot is told that you replied to an earlier message that is no longer available.

For a sleeping bot this comes with the DM that wakes it, as above. In a running session a hook asks Discord for the message, with the bot's own token, and adds the same lines under one naming your message (the attachments line there gives the chat's ID). If that lookup fails, your message still arrives, without the earlier one, and `logs/hook.log` records `reply=lookup-failed`. This applies from a bot's next session: one already running when the daemon updates keeps its old settings until it ends. A session started before 2.3.0 also has no hook for `/model`, `/effort`, `/status`, `/help` or a typed note: none reach it while it is awake (a due note restarts it once it is idle). `/sleep` and then a new message fix that, and the conversation is kept.

## Notes and follow-ups

A note is a short text left for a bot, with a time. When the time comes, the note is due: a sleeping bot wakes up, and writes to you first. This lets a script, a scheduled job or another session reach you through a bot, and lets a bot come back to something later.

Leave one with the `note` command in the sentinel's folder:

```bash
# Now, for example at the end of a script
~/.claude/discord-sentinel/note agent-1 now --origin build "The build finished. Tell me how it went."

# Later: in two hours, or at the next 15:00
~/.claude/discord-sentinel/note agent-1 +2h "Check whether the deploy finished."
~/.claude/discord-sentinel/note agent-1 15:00 "Remind me about the review."
```

For something every day, let `cron` (or `launchd` on macOS) leave the note. Use full paths, and give `cron` a `PATH` where it can find `jq`:

```
PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
0 8 * * * /home/me/.claude/discord-sentinel/note agent-1 now --origin cron "Send me a short summary of yesterday's commits."
```

The time is `now`, `+30m`, `+2h`, `+1d` or a time of day such as `15:00` (24-hour, this computer's clock: today if that time is still ahead, due now if it passed less than two minutes ago, otherwise tomorrow). Options go between the time and the text. `--origin <label>` says who left the note: up to 40 letters, digits, spaces, `.`, `_` or `-`, otherwise the label is dropped. Use `-` as the text to read it from standard input. The command confirms with `Note <id> for agent-1 is due now.`, or with the date, the time and how far away it is: `Note <id> for agent-1 is due <YYYY-MM-DD HH:MM> (local time), in <span>.`, where `<span>` reads like `25 min`, `2 h 5 min` or `1 d 3 h`. `note agent-1` followed by `--list` shows what is pending, and `--cancel <id>` or `--cancel all` removes notes. It needs `jq`, and works while the daemon is stopped; the notes are delivered when it runs again.

From a Claude Code session, `/discord-sentinel:tell <bot> <text>` leaves a note that is due now.

**Follow-ups.** Ask a bot to remind you, or to tell you later how something went, and it leaves a note for itself and says for when. It does the same when it has said it will check back. It wakes with that note even though the earlier session has ended.

**Repeating notes.** For a daily brief or another standing task, ask the bot to do it every day or every weekday (Monday to Friday) at a time. From a shell:

```bash
~/.claude/discord-sentinel/note agent-1 08:00 --every weekday "Send me the morning brief."
```

It takes a time of day only, on your computer's clock, and comes first at the next such time. There is one note: once it is delivered it is moved to the next time instead of removed, so nobody has to set it again. A computer that was off for days delivers it once, late, and then goes on from there. After 3 tries that fail you are told, and it is tried again at its next time. `/notes` shows it as `tomorrow 08:00, every weekday`; `--cancel` and `/notes clear` remove it. There are no other intervals, no end date and no editing: cancel it and leave a new one.

**When a note arrives.**

- **Bot asleep:** it tells you it is waking up, starts a session and then writes to you about the note. The session picks its conversation as for a message from you, so after `/new`, `/continue`, `/project` or `new_conversation_after_hours` it may not be the one in which a follow-up was set.
- **Bot awake:** the note goes into the running session, also while the bot works or has helpers open. The sentinel types the line `[discord-sentinel] A note is due.` into the bot's screen, and the session gets the note with it; the note's own text is never typed. A busy bot reads it at its next step, finishes what it was doing too, and no "waking up" message is sent. It counts against the limits below like a wake. It waits while the bot's last turn failed, a model or effort change is pending, or a usage-limit or trust prompt is up.
- **When the line cannot be typed** (you are attached to the screen, a dialog is open, or `jq` is missing), it is tried again every minute. After 10 minutes, or if the session never takes the note, the sentinel does it the other way: once the bot has been idle for a minute with nothing in the background, it ends the session and starts it again on the same conversation, with the note.
- A note is removed only once the session that got it has finished a turn cleanly (and, for a note typed into a running session, has stopped working). If that session does not start, does not take a typed note within a minute, or stops before then, the note stays, you are told, and it is tried again, no sooner than 15 minutes later. After 3 tries it is set aside as `<id>.json.failed` in `run/<bot>/notes/`. So a note is delivered at least once: if a bot answers you and then stops before its turn ends, or the daemon restarts before the note is removed, the bot gets the same note again.

**A note is never your approval.** Anything that can run commands under your user account can leave one. A bot treats a note from this computer as information or a request to weigh, and is told to ask you in Discord before anything destructive or anything that leaves this computer.

**Limits.** Each bot holds at most 20 pending notes, each at most 2000 characters and due at most 30 days ahead. A bot has at most 6 wakes for notes in an hour and 24 in 24 hours, at least a minute apart. One wake carries up to 10 notes and at most 6000 characters of their text. Beyond that they are kept and delivered later. Your own DMs are not limited by this and do not count. A wake for a note costs what a wake for a message costs: the session reads the bot's conversation again.

Send `/notes` to a bot to see its pending notes, and `/notes clear` to cancel them all.

## Working with your other sessions

An awake bot can work with the other Claude Code sessions you have running on this computer, if its Claude Code version gives it the tools for that. Ask it:

- which sessions you have, and which are busy;
- to pass something on to one of them, or to ask it something and report back;
- to keep several of them working toward one goal;
- to run long work in helpers of its own, at most 3 at a time, while you keep chatting.

It tells you afterwards what it sent, to whom, and what came back.

**The bot's name.** A conversation the bot starts itself is listed as `bot-<name>`, for example `bot-agent-1`, and keeps that name when it is resumed. A conversation the bot joined, or had before 2.3, keeps the name it has. A bot is only in the list while it is awake. If an answer may come after it has gone to sleep, the bot asks the other session to leave it a [note](#notes-and-follow-ups), which wakes it.

**Another session, not you.** A session treats a bot's message as another session's, not as yours. A bot can ask and pass things along, but it cannot approve anything for you. The same holds the other way round: what another session tells a bot is a colleague's word.

**Messages to a bot: `session_messages`.** Set it per bot in `bots.json`:

```json
"agent-1": { "token": "<token>", "label": "Agent 1", "session_messages": "accept" }
```

- `"accept"`: messages from your other sessions are delivered to the bot.
- `"refuse"`: the bot does not act on them, and the sender is told.
- Not set: Claude Code's own default applies. A message from a session in another permission mode then waits in a dialog on the bot's hidden screen, where nobody sees it, and expires. `/doctor` warns about this.

With `"accept"`, any of your sessions can send the bot a message, whatever its permission mode. Bots run in `bypass` by default, so weigh that before turning it on.

In the other direction, a bot's message to a session of yours in another permission mode can be held in a dialog in that session: answer it there within about 5 minutes, or it expires undelivered.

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
- **The folder must exist and be trusted.** The bot never creates a project's folder. A project whose folder does not exist is not offered to an awake bot until the folder exists at the bot's next session. A switch to a missing folder is refused and the bot stays where it was, whichever way you ask for it. If the folder of the project the bot works in disappears, a message to the sleeping bot is answered with a notice and the bot stays asleep until you restore the folder or send `/project default` (that switch works even if the main folder is missing: it is created again at the next wake, as before). Trust each folder as described in [Trusting the project folder](#trusting-the-project-folder).
- **Names and mistakes.** A name that does not fit the rule, or a value that is not an absolute path, is ignored, and `/doctor` warns about it. If you remove the project the bot is working in from `projects`, the sleeping bot goes back to `default` and tells you; its conversation there is kept, and you get back to it by adding the project again and sending `/project <name>`.

`/configure` adds, changes and removes projects, and `/bots` shows each bot's current project.

## Permissions and security

- **Only your DMs wake a bot.** DMs from anyone other than `owner_id` are ignored, as are server channels and other bots. The other thing that wakes it is a [note](#notes-and-follow-ups) left on this computer by something running under your user account. During a session, the Discord channel plugin's allowlist, which the daemon creates with your ID, decides who can talk to it.
- **The default is full access.** `permission_mode` defaults to `bypass`, which runs Claude Code with `--dangerously-skip-permissions`: a bot can do anything your account can do, in that project and beyond it. Protect your Discord account accordingly.
- **Other modes ask you.** With `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan`, the session runs in that Claude Code permission mode, and permission prompts reach your DM as **Allow / Deny** buttons through the official Discord channel plugin. This needs Claude Code 2.1.234 or later.
- **Tokens** are stored in `bots.json` (mode 0600) and copied into each bot's channel `.env` and spawn script, readable only by you. The daemon redacts them from its logs.
- **Nothing secret on command lines.** The text of your DMs and your bot tokens are never passed on a command line, where other users of the machine could read them (the `add-bot` script still accepts a token as an argument if you type it that way yourself, and so does `note` with its text: give `-` and pass private text on standard input). A token you paste into the chat is part of that conversation's transcript.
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
| A note has not arrived | `/notes`: is it still pending and due? An awake bot gets it in its running session; if the line cannot be typed there (you are attached, or a dialog is open), after 10 minutes and a minute of being idle. |
| Your other sessions' messages never reach it | Set [`session_messages`](#working-with-your-other-sessions). |

### Messages the bot sends you

| The message says | What to do |
|---|---|
| Waking… I'll answer your message | Nothing; wait. |
| Still settling from its last session | Send your message again in a few seconds. |
| Exited before answering your message | Run `/doctor`, then DM the bot again. |
| Blocked by the workspace-trust prompt (session ended) | [Trust the folder](#trusting-the-project-folder), then DM the bot again. |
| Started 2 minutes ago but not ready | Look at the session; it may be waiting on a prompt. |
| Stuck on the usage-limit prompt (session ended) | DM after the limit resets; the conversation resumes. |
| A turn failed because of the usage limit (session still up) | DM again after the limit resets. |
| Authentication failure (session ended) | DM again. If it repeats, run `claude` in a terminal and log in. |
| Claude rejected the account (session ended) | Check your Claude account, then DM again. |
| Billing error | Check your plan or API credits. |
| Model not found | Fix `model` in `/configure`; it applies from the next session. |
| A turn failed, with the error type (session still up) | Send your message again. |
| A turn failed, with the error type, and the session has ended | DM the bot again. |
| Sentinel started, managing N bots | Nothing: the daemon started or restarted. |
| Updated to a version, restarting | Nothing. |
| **Agent 1** will start a new conversation with your next message. The previous one is kept on disk and the bot's memory files are untouched. | Nothing: that is the answer to `/new`. |
| **Agent 1** is already asleep. Send any message to wake it. | Nothing: that is the answer to `/sleep` sent to a sleeping bot. |
| ⚠️ **Agent 1** could not start a new conversation: its saved conversation file could not be replaced. Nothing changed. Run /doctor. | Run `/doctor`. The conversation was not reset, and if the bot was awake its session has ended. A `/new some text` sent to a sleeping bot did not wake it. |
| **Agent 1** will pick up the conversation last used 2 hours ago in `/home/me/code/app` with your next message. The one it had is kept on disk. | Nothing: the answer to `/continue`. |
| **Agent 1** found no other conversation in `/home/me/code/app`. Nothing changed. | Nothing: there is no other conversation in that folder to pick up. |
| ⚠️ **Agent 1** could not change conversation: its saved conversation file could not be replaced. Nothing changed. Run /doctor. | Run `/doctor`. The conversation is the one it was, and if the bot was awake its session has ended. A `/continue some text` sent to a sleeping bot did not wake it. |
| **Agent 1** now works in **docs** (`/home/me/code/docs`). Your next message continues its conversation there. | Nothing: the answer to `/project docs`. |
| **Agent 1** now works in **docs** (`/home/me/code/docs`). Your next message starts a new conversation there. | Nothing: the answer to `/project docs` for a project without a saved conversation. |
| **Agent 1** is working in **docs** (`/home/me/code/docs`). Projects: default, docs, api. Send **/project <name>** to switch. | Nothing: the answer to `/project`. |
| **Agent 1** has no project named **docz**. Projects: default, docs, api. | Check the name. |
| **Agent 1** has one project folder, `/home/me/code/app`. More can be added with /configure. | Nothing: the answer to `/project` when the bot has no `projects`. |
| ⚠️ **Agent 1** could not switch to **docs**: its folder does not exist. It is still working in **default**. | Create the folder, or fix the path with `/configure`. The other reasons are "its saved conversation files could not be updated" (run `/doctor`) and "it is not a configured project" (it was removed from `projects` a moment ago). |
| **Agent 1** went back to its main folder: its project **docs** is no longer configured. Its conversation there is kept; add the project again and send **/project docs** to return to it. | Nothing, unless the removal was a mistake: add the project back with `/configure`, then send `/project docs`. |
| ⚠️ **Agent 1** cannot start: the folder of its project **docs** (`/home/me/code/docs`) does not exist. Restore the folder, or send **/project default** to go back to its main folder. | Restore the folder, or send `/project default`. The bot stays asleep and your message was not delivered. |
| 🔔 **Agent 1** is waking up for a follow-up it set. | Nothing; wait. It can also say "a note left on this computer" or, for several, "2 notes". |
| ⚠️ **Agent 1** did not get through a follow-up it set. Nothing is lost: it will try again. | Nothing at first: the session did not start, or stopped before finishing. If it repeats, run `/doctor`. |
| ⚠️ **Agent 1** did not get through a note in 3 tries. The note was set aside as 1796300000000-0a1b2c3d.json.failed in its notes folder. | Run `/doctor`. Read the file in `run/<bot>/notes/` and leave the note again if you still want it. |
| ⚠️ **Agent 1** has notes due, but it has reached its limit of wakes for notes (6 an hour, 24 a day). They are kept and will be delivered later. /notes lists them. | `/notes` to see them. If a bot keeps setting follow-ups you do not want, send `/notes clear`. |
| ⚠️ **Agent 1** did not get through a repeating note in 3 tries: Send me the morning brief. It is due again tomorrow 08:00, every weekday. | Run `/doctor` if it keeps happening. The note is kept. |
| **Agent 1** has 2 pending: | Nothing: the answer to `/notes`, with one line per note below it, such as `• today 15:00 — its own follow-up — Check the deploy`. |
| **Agent 1** has no notes pending. | Nothing: the answer to `/notes` or `/notes clear` when there are none. |
| Cancelled 2 pending notes of **Agent 1**. | Nothing: the answer to `/notes clear`. |
| Could not update to a version | Run `/doctor`; the previous version keeps running. |
| Could not reinstall its dependencies | Run `/doctor`. |
| Stuck in a gateway-reclaim loop, restarting | If it repeats, check `/sentinel logs`. |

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
| Pending notes | `run/<bot>/notes/` |
| Channel config | `~/.claude/channels/discord-<bot>/` |
| Service (macOS) | `~/Library/LaunchAgents/com.claude.discord-sentinel.plist` |
| Service (Linux) | `~/.config/systemd/user/claude-discord-sentinel.service` |

## Trusting the project folder

Claude Code asks you to trust a folder before working in it, even in `bypass` mode, and a bot cannot answer that prompt. Do one of these:

- Put the bot's project inside a folder you already use with Claude Code; a new subfolder of a trusted folder is not prompted.
- Run `claude` in the project folder once and accept the prompt.

If a bot hits the prompt anyway, the daemon ends the session and DMs you. The same goes for every folder in a bot's [`projects`](#one-bot-several-projects).

## Updating

```
/update
```

It refreshes the plugin, waits for the daemon to update itself from it (about a minute), reinstalls the daemon if that does not happen (unless the new version was rejected), and runs the doctor, rewriting an old service unit if the doctor asks. Restart Claude Code afterwards to load new commands. Your bots and personalities are kept.

The daemon also updates itself whenever it finds a newer installed version of the plugin. It installs dependencies first and checks that the new daemon loads before replacing itself; if either fails, the previous version keeps running, you get a DM, and it retries in an hour. A restart waits while a bot is waking.

## Upgrading from 1.x

Update the plugin, restart Claude Code, then run `/update`:

```bash
claude plugin marketplace update discord-sentinel
claude plugin update discord-sentinel@discord-sentinel
```

Run `/doctor` afterwards. If it reports a token in a log file, reset that bot's token in the Developer Portal, store the new one with `/configure`, and delete the file.

On Linux, run `/update` even if the daemon has already updated itself: the 1.x service unit ends running bot sessions whenever the daemon restarts, and `/update` rewrites it.

What changes:

- The DM that wakes a bot is answered, so you no longer retype it.
- Each bot's first session after the upgrade continues the newest conversation in its project folder, as before. From then on, each bot resumes its own.
- The plugin no longer installs global hooks.
- `sentinel-lock.sh` and the SessionStart hook are gone. Starting a bot session by hand, outside the daemon, is no longer supported.
- `/sleep` still works.
- `owner_id` must be a quoted string in `bots.json`.
- Daily daemon logs older than 30 days are deleted.
- `remember` is required: after the upgrade `/doctor` reports a `memory` failure until it is installed (`claude plugin install remember@claude-plugins-official`).

See the [changelog](CHANGELOG.md) for everything else.

## Upgrading from 2.0

Run `/update`; nothing in `bots.json` has to change. Afterwards `/doctor` reports a `memory` failure until the required `remember` plugin is installed: `claude plugin install remember@claude-plugins-official`. The failure does not hold up the update or the daemon; without the plugin, bots keep no memory between conversations.

## Uninstall

```bash
~/.claude/discord-sentinel/uninstall                      # service, daemon files and running sessions
claude plugin uninstall discord-sentinel
claude plugin marketplace remove discord-sentinel
```

Your bot data is kept. To delete it too, including stored tokens:

```bash
rm -rf ~/.claude/discord-sentinel
rm -rf ~/.claude/channels/discord-*
```

## A second install

To try a version beside your live one, set `SENTINEL_DIR` to another folder and `SENTINEL_SKIP_SERVICE=1` when running `scripts/install-daemon.sh`; a second folder cannot be installed as a service. You start that daemon yourself (add `SENTINEL_DISABLE_AUTOSYNC=1` to keep it on the version you installed), and its uninstall and doctor leave the service alone. Register each bot in only one install: channel folders and `screen` session names are shared by the whole machine.

## Contributing

Pull requests go to the `dev` branch. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and rules.

## License

[MIT](LICENSE)
