# Notes and follow-ups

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

**A bot on a copy of one of your sessions.** A note is never delivered into the copy (see [Answer a session from Discord](other-sessions.md#answer-a-session-from-discord)). A sleeping bot returns to its own conversation first, delivers the note there and tells you that `/take last` goes back. An awake bot holds the note while you are active in the copy (a message from you in the last 30 minutes, or a turn under way), then the session ends and the bot returns; repeating notes work the same. The notice for a note that waits too long is not sent for a note held this way.
