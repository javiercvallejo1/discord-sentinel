# Working with your other sessions

An awake bot can work with the other Claude Code sessions you have running on this computer, if its Claude Code version gives it the tools for that. Ask it:

- which sessions you have, and which are busy;
- to pass something on to one of them, or to ask it something and report back;
- to keep several of them working toward one goal;
- to run long work in helpers of its own, at most 3 at a time, while you keep chatting.

It tells you afterwards what it sent, to whom, and what came back.

**The bot's name.** A conversation the bot starts itself is listed as `bot-<name>`, for example `bot-agent-1`, and keeps that name when it is resumed. A conversation the bot joined, or had before 2.3, keeps the name it has. A bot is only in the list while it is awake. If an answer may come after it has gone to sleep, the bot asks the other session to leave it a [note](notes.md), which wakes it.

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

## Answer a session from Discord

You are away from your desk and one of your own Claude Code sessions there waits for an answer. Needs a Claude Code that has `claude agents` (tried with 2.1.358).

1. Send any bot `/sessions`. It lists your open sessions: number, name, last two parts of the folder, state (`idle`, `waiting` for a dialog, or `working`) and for how long, and the start of what each said last. Those that wait for you come first. Left out: the bots' own sessions, sessions started by tools, those in a temporary folder and those without a saved conversation. The numbers are those of the list as it was sent, kept for an hour by the bot that sent it.
2. `/take 2` puts the bot on **a copy** of session 2, in the same folder. The bot shows you the end of what the session said last. Your next message carries on there: answer the question as yourself. If a dialog is open on the session's screen (a question with options, or a request for permission), Claude Code has not saved it yet, so the bot cannot show it: send `ask me again` and the copy asks you in Discord. `/take 2 some text` hands the text over at once. A session that is still working is refused. A session another bot has taken is refused, naming that bot.
3. The session at your desk is not changed and keeps running. `/resume <id of the copy>` in its terminal shows what was done in the copy; `/back` tells you the id and the command (`claude --resume <id>` in the folder). If a dialog is still open there, press Esc and do not answer it: the original would do the work a second time.
4. `/back` returns the bot to its own conversation and project. `/take last` goes back to the copy it came back from, with no new fork, unless you have it open at your desk: then take it from the list.

On a copy, the bot is told that the earlier "user" turns were you at the terminal, that you now read only Discord, and that helpers and background work of the original did not come along. Its permissions are never looser than the original's: the stricter of that session's mode and the bot's own (`plan`, then `manual` or `dontAsk`, then `acceptEdits`, `auto`, `bypass`). The answer to `/take` says the mode when it is not the bot's own. The age limit `new_conversation_after_hours` does not apply to a copy. If the copy cannot be opened, or its folder or conversation is gone, the bot returns to its own conversation and tells you; it never starts an empty one in your folder. `/status` shows a copy as `Session: a copy of "name"`.

**`/sessions on`** makes the bot you send it to tell you when one of your sessions has been `idle` or `waiting` for 2 minutes with nothing happening, once per wait, with the end of what it said (at most 600 characters) and the `/take <number>` for it. What already waits when you turn it on is not reported: the answer is the list. Only one bot at a time: turning it on in another moves it. It is checked once a minute, survives a restart, and is off by default. `/sessions off` ends it.

**Several bots.** Notes never go into a copy. A due note for a sleeping bot on a copy returns it first, delivers the note in its own conversation, and tells you in one line that `/take last` goes back. An awake bot on a copy holds the note while you are active there (a message from you in the last 30 minutes, or a turn under way); then the session ends, the bot returns and delivers it. See [Notes](notes.md).
