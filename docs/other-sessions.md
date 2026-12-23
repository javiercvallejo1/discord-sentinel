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
