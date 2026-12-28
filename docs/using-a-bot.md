# Using a bot

## Commands you can send a bot

`/sleep`, `/new`, `/continue`, `/project`, `/notes`, `/model`, `/effort`, `/status`, `/help`, `/compact`, `/goal`, `/sessions`, `/take`, `/back`, `/usage` and `/update` are different from the [commands in Claude Code](#commands-in-claude-code): send them **to the bot in Discord**, as the owner. Anything else you send, including other messages that start with `/`, is a normal message and wakes the bot.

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
| `/compact` | Once the current turn is over, the sentinel types `/compact` into the session and tells you the size before and after. The size after is the conversation's own, without the instructions and tools every session loads; `/status` shows the full context after the next message. It takes no words. Until the compaction shows, the session is not ended for idleness, age, a note or a new setting. | The bot answers that it is asleep and nothing is done: Claude Code compacts long conversations by itself. No session starts. |
| `/goal some text` | Once the current turn is over, the sentinel sets the goal in the session and tells you. Claude Code then keeps the bot working until the goal is met, and the bot tells you the result. At most about 400 characters, on one line (emoji and other wide characters count twice). | Wakes the bot with `some text` as its message, then sets the goal. |
| `/goal` | The daemon answers with the goal, its state and the last check, or says there is none. Nothing is typed. | The same. No session starts. |
| `/goal clear` (also `stop`, `off`, `reset`, `none`, `cancel`) | Typed at once, also in the middle of a turn; the bot confirms when the goal is gone. | With an active goal, the bot says that it carries on at the next message, so send `/goal clear` then. No session starts. |
| `/sessions` | The daemon lists your own open Claude Code sessions on this computer: number, name, folder, state and how long, and the start of what each said last. The session goes on. | The same. No session starts. |
| `/sessions on`, `/sessions off` | Turns on, or off, a message from this bot when one of your sessions has been idle or waiting for 2 minutes. See [Working with your other sessions](other-sessions.md#answer-a-session-from-discord). | The same. |
| `/take 2` | When the turn is over, the session ends and the bot goes onto a copy of session 2 of the last list. It tells you what that session said last. | The same, at once. |
| `/take 2 some text` | As `/take 2`; the text is not carried over, and the bot says to send it again. | Goes onto the copy and wakes the bot with `some text` as its first message there. |
| `/take last` | As `/take 2`, onto the copy the bot came back from last. | The same, at once. |
| `/back` | When the turn is over, the bot returns to its own conversation and project, and says how to open the copy at your desk. | The same, at once. |
| `/update` | The daemon looks for a newer version of the plugin. If there is none it says so; otherwise it says it is installing it, updates the plugin and the daemon restarts by itself. Sessions keep running. See [Updating](updating.md). | The same. No session starts. |
| `/help` | The daemon lists the commands a bot takes (`/project` only for a bot with projects). The session goes on. | The same list. No session starts. |
| `/usage` | The daemon answers for every bot of the pool: the tokens its sessions used today and in the last 7 days. The session goes on. | The same. No session starts. |

`/new`, `/continue` and `/project <name>` on a bot that is on a copy of a session return it to its own conversation first, then do what they say there. `/sleep` changes nothing: the next message carries on with the copy.

A sleeping bot answers any other text after `/notes` with the list too, without waking. See [Notes and follow-ups](notes.md).

`/continue` picks the most recently used conversation in the folder of the bot's current project, other than the one the bot has now. That can be one you had in a terminal there, or one of another bot that shares the folder. Sent right after `/new`, it goes back to the most recent conversation there. The age limit of `new_conversation_after_hours` does not apply to the wake that picks up the chosen conversation. Only the command with its slash does this: the plain word, as in "continue" or "continue with the deploy", is an ordinary message, and the bot carries on with what it was doing.

For an awake bot `/compact` and `/goal` need `jq` too. Only one of them at a time is on its way: a newer one replaces one not yet typed, and is refused while a typed one has not taken effect (except `/goal clear`). If it cannot be typed, or nothing shows that it took effect, within 10 minutes, or the session ends first, you are told. A goal outlives its session: the next message to the conversation carries it on.

`/model`, `/effort`, `/status` and `/help` are answered by the sentinel itself, not by the model. A model is `fable`, `opus`, `sonnet`, `haiku` or `opusplan` (each but `opusplan` also with `[1m]`), or a full `claude-…` id; an effort level is `low`, `medium`, `high`, `xhigh` or `max`; `default` removes the bot's setting. For an awake bot this needs `jq`: without it the message reaches the model like any other. `/status` leaves out what is not known.

`/project` is for bots with [several projects](settings.md#one-bot-several-projects); `/projects` works the same.

| You send | Bot awake | Bot asleep |
|---|---|---|
| `/project` | The bot answers from its list of projects and does nothing else. | The bot lists its projects and says which one it works in (a bot with no `projects` says it has one folder). No session starts. |
| `/project docs` | The bot replies with one line and the session ends; once it is back to idle it tells you which project it now works in. Only the command does this: if you ask in words, the bot tells you to send `/project docs`. If the switch cannot be done after all (the folder disappeared, or the project was removed from `projects` meanwhile), the session is not ended and you get a notice instead. | The bot switches at once and tells you, also when it is already in that project. No session starts. The name is not case sensitive, and an unknown name is answered with the list. |
| `/project docs some text` | The bot says that your next message goes to that project and asks you to send the text again, and the session ends. | Switches, then wakes the bot in that project with `some text` as its first message. Sent within 15 seconds of the previous wake, it is answered with a request to resend, and nothing is switched. If the switch fails, you are told and the bot is not woken. |

The previous conversation is kept on disk and the bot's memory files are untouched.

**Why start new conversations.** A bot resumes its saved conversation on every wake, and that conversation grows with every wake: each one re-attaches the whole conversation's context before your message is read, so a long-lived conversation costs more to wake than a new one. Send `/new` when a topic is finished, or set `new_conversation_after_hours` so that a conversation that has been quiet for that long is replaced at the next wake by itself. Limiting a bot's plugins trims the start-up of a session, but does not stop the growth.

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

A [note](notes.md) that is due wakes a bot too. Then the bot writes to you first.

**A wake is not lost silently.** If the session exits before answering, the bot tells you. If you DM again within 15 seconds of the previous wake, it asks you to resend in a moment. Every failed turn is reported (repeats in quick succession are held back).

The next DM resumes the same conversation, unless you started a new one with `/new`, chose another with `/continue`, it is older than `new_conversation_after_hours`, or it was made in another project folder than the one the bot works in now. If that conversation no longer exists (Claude Code deletes old transcripts, after 30 days by default), the bot starts a fresh one. If it cannot be resumed, the bot retries fresh once with the same message, and keeps the earlier conversation for next time if that fails too. When a conversation is replaced, the sentinel does not delete it: it stays on disk until Claude Code's own cleanup removes it.

**The first wake joins what is there.** A bot's first wake in the folder of its own `project` continues the newest conversation in that folder, which may be a session you have open in a terminal. This is intended: the bot joins that work. Send `/continue` to do it again later, on purpose, or `/new` to give the bot a conversation of its own. Two running sessions on one conversation each keep their own memory of it from the moment the second one starts. (A [named project](settings.md#one-bot-several-projects)'s first conversation always starts new.)

The daemon also DMs you when it starts, when it updates itself, and when a session [needs attention](troubleshooting.md#messages-the-bot-sends-you).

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

## What your bots use

`/usage` lists every bot with its tokens today and over the last 7 days, in three kinds: **written** (what the bot wrote: output), **new** (input read for the first time) and **re-read** (the conversation, read again from the cache with every turn, so it is by far the largest). A bot that has used none says `none`.

The sentinel counts what a bot's own sessions use, helpers included, in `run/<bot>/usage.json`, which only you can read. The counts start when 2.7 is installed: what was used before is not counted (a session already running at the update is counted from its start), and neither is what you do in a bot's folder in a terminal. They are tokens, not a share of your plan's limit: Claude Code's own `/usage` shows that. A day is the local date; 35 days are kept.

## Commands in Claude Code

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
| `/discord-sentinel:tell <bot> <text>` | Leave a [note](notes.md) for a bot, due now. |
