# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [2.7.0-beta.1] - Unreleased

A beta, for a test bot. Updating needs nothing in `bots.json`.

### Added

- **`/sessions`** lists your own Claude Code sessions that are open on the computer: name, folder, state, how long, and the last thing each said. The numbers it gives are what `/take` uses.
- **`/take <number>`** puts a bot on a copy of one of those sessions, in its folder, with permissions never looser than that session's. Your next message carries on with it and the session at your desk stays as it is; `/take <number> <text>` hands over the text at once and `/take last` goes back to the copy the bot left. **`/back`** returns the bot to its own conversation and says how to open the copy at your desk. `/new`, `/continue` and `/project <name>` return first. To a bot at work, `/take` and `/back` wait for its turn to end (10 minutes at most).
- **`/sessions on`** makes one bot tell you when one of your sessions has been idle or waiting for 2 minutes, once per wait, with the end of what it said and the `/take` for it. It survives a restart; `/sessions off` ends it.
- Text from other sessions that a bot sends to Discord never pings anyone: replies no longer resolve mentions.
- **`/usage`** lists every bot of the pool with the tokens its sessions used today and in the last 7 days: written (output), new (input read for the first time) and re-read (from the cache). The daemon counts them from each session's conversation and its helpers' in `run/<bot>/usage.json`, from the 2.7 install on. They are tokens, not a share of a plan's limit.
- **`/update` from Discord** refreshes the plugin, installs a newer version and lets the daemon update itself; the same bot answers at once. Once a day the daemon also looks for a newer version and tells you once per version. `"check_updates": false` in `_config` turns the daily look off.

## [2.6.0] - 2026-12-24

Updating from 2.5 needs nothing in `bots.json`: `/update`. The new commands also reach a running session, if it was started by 2.3.0 or later.

### Added

- **`/compact` from Discord** compacts an awake bot's conversation and answers with its size before and after.
- **`/goal <text>` from Discord** keeps a bot working until the goal is met; the bot then tells you the result. It wakes a sleeping bot. `/goal` shows the goal and the last check, `/goal clear` ends it, and `/status` shows an active one. A goal outlives `/sleep`: the next message carries it on.
- When a note has been due for 30 minutes and an awake bot has not taken it, you are told, once.

### Changed

- The README is short now: what the plugin is, the quickstart and the commands. The details moved to pages in `docs/`.

### Fixed

- **A note no longer waits for ever for a busy bot.** After a typed line that got no answer, the sentinel types it again later instead of only waiting for the bot to be idle, which one with a helper open never was. A session from before 2.3.0 cannot be typed to at all: there you get the notice above.
- A bot working towards a goal is no longer ended between two turns for a note, a changed setting or the idle timeout, unless it has been still for 10 minutes or Claude Code has paused the goal. A note it has taken no longer holds back the next one.
- A `/compact` typed in the session no longer makes the bot look busy until its next message.
- Nothing is typed over a panel that says "esc to close".
- `/status` shows only the size at which the last compaction ran. The size after it left out the instructions and tools every session loads, so it read as a bigger saving than it was; the `Context` line has the full size.

## [2.5.0] - 2026-12-23

Updating from 2.4 needs nothing in `bots.json`: `/update`. The bots behave as in 2.4.3: this release changes how the daemon is built, not what it does.

### Changed

- **The daemon's source is now about 30 modules in `src/`** instead of one file of 4,700 lines. What is installed is still the single file `sentinel/sentinel.ts`, now built from them.
- The tests are split by area, and `bun run test` runs them several files at a time.

### Added

- **Beta versions.** An install on `2.5.0-beta.1` now takes `2.5.0-beta.2` and then `2.5.0`; until now all three counted as the same version.
- `CONTRIBUTING.md`, `SECURITY.md`, and templates for issues and pull requests. Pull requests go to the `dev` branch; `main` holds releases.
- `bun run deploy:test <folder>` copies a build into a test install. It refuses the live one.

## [2.4.3] - 2026-12-14

Updating from 2.4 needs nothing in `bots.json`: `/update`.

### Fixed

- A note's line is no longer typed into a session started before 2.3.0, which has no hook to answer it: that session is restarted for the note once it is idle. `/doctor` warns about such a session while it is awake. `/model`, `/effort`, `/status` and `/help` do not reach it either, whatever the notes of 2.4.1 and 2.4.2 say about sessions already running; `/sleep` and a new message fix that, and the conversation is kept.

## [2.4.2] - 2026-12-14

Updating from 2.4 needs nothing in `bots.json`: `/update`. It applies at once, also to sessions already running; a session learns that it can set repeating notes the next time it starts.

### Added

- **Repeating notes**: `note <bot> 08:00 --every weekday "..."` (or `--every day`), or ask the bot for it in Discord. Once delivered, or given up after its tries, the note moves to its next time instead of being removed, so a daily brief no longer depends on the bot setting it again. `/notes` shows it, and it is cancelled like any note.

### Changed

- **A due note now reaches an awake bot in its running session**, also while it works or has helpers open. Until now it waited for the bot to be idle, which a bot with an open helper never is. The sentinel types a fixed line into the bot's screen and the session gets the note with it; the note's own text is never typed, and Enter is never pressed in an open dialog. If that cannot be done, the session is restarted once it is idle, as before.

## [2.4.1] - 2026-12-14

Updating from 2.4.0 needs nothing in `bots.json`: `/update`. It applies at once, also to sessions already running.

### Added

- **`/model` and `/effort`**, sent to a bot, show or change what it runs on: `/model sonnet`, `/effort high`, or `default` to go back to Claude Code's own setting. The value is saved in `bots.json`. A sleeping bot stays asleep and uses it from its next message; an awake one finishes what it is doing, ends the session and tells you, and your next message continues the same conversation with the new value.
- **`/status`**, sent to a bot, says what it is doing, its project, model and effort, the size of its context, its last compaction and its pending notes. It does not wake the bot.
- **`/help`**, sent to a bot, lists the commands it takes. It does not wake the bot.

The sentinel answers these itself, so they cost no tokens on a sleeping bot and work only for the owner.

### Fixed

- A message that has started a turn now ends the bot's idle state at once, so a due note or the idle timeout no longer ends the session under it.

## [2.4.0] - 2026-12-14

Updating from 2.3 needs nothing in `bots.json`: `/update`. It applies at once, also to sessions already running.

### Fixed

- **Helpers a bot starts no longer count as the bot.** An agent team's helpers run with the bot's hooks. Starting one replaced the bot's saved conversation with the helper's, so the bot could come back in the wrong conversation, and a helper that finished or hit a usage limit was taken for the bot doing so, with a false notice. A helper's hooks now do nothing, and leave one line in `logs/hook.log` (`helper=ignored`).

## [2.3.0] - 2026-12-10

Updating from 2.2 needs nothing in `bots.json`: `/update`. All of it applies from a bot's next session: a session already running when the daemon updates keeps its old settings and instructions until it ends.

### Added

- **Notes.** Anything on this computer can leave a note for a bot with the new `note` command (`~/.claude/discord-sentinel/note`), due now or later. A due note wakes a sleeping bot, which tells you about it in Discord. A note stays until a session has finished a turn with it, so it is delivered at least once. An awake bot gets it once it has been idle for a minute: its session ends and starts again on the same conversation. At most 20 notes pending per bot, at most 30 days ahead, and at most 6 wakes for notes an hour and 24 a day. `/tell <bot> <text>` leaves a note from a Claude Code session.
- **Follow-ups.** Ask a bot to remind you or to report back later, and it leaves a follow-up note for itself.
- **`/notes`**, sent to a bot, lists its pending notes; `/notes clear` cancels them.
- **A fixed session name.** A conversation a bot starts is listed as `bot-<name>`, so your other sessions can reach it while it is awake. A conversation it joined or already had keeps its name.
- **`session_messages`** per bot (`"accept"` or `"refuse"`): what happens to messages from your other sessions. Without it, a message from a session in another permission mode waits in a dialog nobody sees, and expires.
- Bots are told how to work with your other sessions: a bot speaks there as a colleague, not as you.
- `/doctor` reports each bot's notes and its `session_messages` setting.

### Fixed

- A note now reaches a bot that has been awake for a long time, and the idle timeout now fires, even after Claude Code has written housekeeping lines to the conversation file after the last turn, or has compacted the conversation while the bot was idle.

## [2.2.0] - 2026-12-03

Updating from 2.1 needs nothing in `bots.json`: `/update`. Both features apply from a bot's next session: the daemon writes a session's settings and instructions when it starts it, so a session already running when the daemon updates keeps the old ones until it ends.

### Added

- **Reply context.** Use Discord's Reply on an earlier message and the bot sees the message replied to: its author, time, text (cut after 4000 characters) and number of attachments. It works asleep and awake, and for old messages. A deleted message is reported as no longer available. In a running session a new prompt hook looks the message up with the bot's token; if that fails, your message arrives without it.
- **`/continue`**, sent to a bot: its next message picks up the most recently used other conversation in the folder of its current project, including one you had there yourself. It is the counterpart of `/new`. A sleeping bot switches at once and stays asleep; `/continue some text` switches and wakes the bot with that text. An awake bot replies with a line, ends the session and tells you (with extra text it asks you to send the text again); with no other conversation the session is not ended and you are told. Only the command does this, not a request in words. `new_conversation_after_hours` does not replace the chosen conversation before it has been picked up.
- `/doctor` says when a bot's next message picks up a conversation chosen with `/continue`.

## [2.1.0] - 2026-12-03

Updating from 2.0 needs nothing in `bots.json`: `/update`, and every key below is optional.

### Added

- **`/new`**, sent to a bot, starts a new conversation. A sleeping bot answers at once and stays asleep; `/new some text` starts the new conversation with that text. An awake bot replies with a line, ends the session, and tells you when its next message will start a new conversation (with extra text it asks you to send the text again). Only the command does this, not a request in words. The previous conversation is kept on disk and the bot's memory files are untouched.
- **`/project`** (or `/projects`), sent to a bot, lists its projects and switches between them; see `projects` below. `/project docs` switches (a sleeping bot at once, an awake one by ending its session and telling you when it is back); `/project docs some text` switches and wakes the bot in that project with that text.
- **`/sleep`** sent to a bot that is already asleep is answered ("already asleep") instead of starting a session just to end it.
- **`projects`** per bot: more project folders the bot can switch between, one at a time, each with its own conversation. A project's first conversation always starts new and never picks up conversations you had in that folder yourself. `default` is the bot's own `project`.
- **`new_conversation_after_hours`** per bot (a number; text such as `"8"` is ignored): a wake starts a new conversation when the saved one was last written more than that many hours ago. A long-lived conversation grows with every wake, and this keeps it from doing so for ever.
- **`plugins`** per bot: the plugins a bot's sessions keep, besides the Discord channel plugin and `remember`, which are always kept. Absent keeps every plugin, as in 2.0; `[]` keeps only those two. A plugin left out does not load in that bot's sessions, so its hooks do not run there. Matching is exact and case sensitive. `remember` stores memory per folder, and git worktrees of one repository share that repository's memory. So each project of a bot has its own memory unless two projects are worktrees of the same repository, and bots that share a folder (or worktrees of one repository) share one.
- `/configure` sets `plugins` (offering the installed plugins), `new_conversation_after_hours` and `projects`. `/bots` shows each bot's current project, conversation state (whether the next message resumes the saved conversation or starts a new one) and kept plugins. `/doctor` checks `plugins`, `projects`, `new_conversation_after_hours` and `memory` (the `remember` plugin), and warns about entries that are not valid, match nothing or whose folder is missing.

### Changed

- `remember` is required: it is what lets a bot keep what matters between conversations. `/install` installs it, `/doctor` fails without it (or with it turned off), and a `plugins` list cannot drop it.
- A saved conversation is resumed only if it was made in the folder the bot works in. After you change a bot's `project`, its next message starts a new conversation, and the old one stays on disk. Conversations saved by 2.0 carry no folder and keep resuming.
- Nothing fails silently. If a new conversation cannot be started, the bot says so. If a switch of project cannot be done, the bot says so and stays where it was; an awake bot keeps its session. If the folder of the project a bot works in is gone, a message to the sleeping bot is answered with a notice and the bot stays asleep. If that project is removed from `projects`, the bot goes back to its main folder and says so; its conversation there is kept, and you get back to it by adding the project again and sending `/project <name>`.
- A `/new` or `/project` request made in a session is never lost, even if the daemon restarts before it is carried out.
- A project whose folder does not exist is not offered to an awake bot until the folder exists at its next session.
- `/doctor` reads the marker left by `/new` as healthy: a new conversation starts on the next message.

## [2.0.0] - 2026-12-01

Upgrading from 1.x? Read [Upgrading from 1.x](README.md#upgrading-from-1x).

### Added

- The DM that wakes a bot is handed to the new session and answered; nothing needs retyping.
- Each bot resumes its own conversation instead of the newest one in the project folder.
- Per-bot `permission_mode`. Modes other than `bypass` send permission prompts to the owner's DM.
- Per-bot `idle_timeout_minutes`.
- A wake is never lost silently: the owner is told when a session exits before answering, and when a DM arrives within 15 seconds of the previous wake and has to be sent again.
- DMs to the owner for every kind of failed turn (authentication and account failures end the session), a session stuck on the trust prompt, a session that never reports ready, and an update that fails.
- `/doctor`, including `doctor --status`, which the commands use to read bot state.
- `add-bot --token-file` and `add-bot -` (token on stdin). `/add-bot` and `/configure` hand tokens over in a file that is deleted afterwards.
- `status.json`, the daemon's published state, removed on a clean shutdown.
- MIT `LICENSE`, and `shellcheck` in CI.

### Changed

- The daemon updates itself from the installed plugin by version, and deploys the files listed in `sentinel/runtime-files.txt`.
- On start, the daemon restores missing or changed companion files, which completes an upgrade done by an older daemon.
- An update installs dependencies first and checks that the new daemon loads before it replaces the running one; if either fails, the previous version keeps running. The restart waits while a bot is waking.
- A saved conversation that cannot be resumed is retried fresh once, with the same message; if that fails too, the saved conversation is kept.
- The usage-limit recovery needs the prompt on two consecutive checks. A session waiting for input is ended only if its last turn failed on the usage limit, and one in the middle of a turn only if its transcript did not change between the checks.
- A turn failure recorded just before a session exits is still reported, and a notice is not held back when the daemon cannot list `screen` sessions. A failed or unfinished screen capture is ignored for that check. A bot removed from `bots.json` while logging in is not reconnected.
- The daemon keeps each bot's allowlist in step with `owner_id`, including when it is cleared. `owner_id` must be a quoted string.
- `/update` refreshes the plugin first, waits for the daemon to sync, reinstalls if it did not (unless the new version was rejected), and rewrites an old service unit.
- On Linux, restarting the daemon no longer ends running bot sessions (`KillMode=process`; an existing unit is rewritten by the installer, which `/update` runs when the doctor asks).
- A second install directory (`SENTINEL_DIR`) is installed without a service, and its uninstall and doctor leave the service alone.
- `/sleep` is now a request file the daemon acts on, instead of the session killing its own process.
- A session is treated as dead when its `screen` disappears, even if its process ID is in use. The daemon never signals a process whose `screen` session is gone.
- Notifications are in English.
- `/bots` and `/sentinel status` report sessions, settings and the daemon's state.

### Removed

- Global plugin hooks: nothing from this plugin runs in your other Claude Code sessions.
- `sentinel-lock.sh` and the SessionStart hook script. Starting a bot session by hand, outside the daemon, is no longer supported.

### Fixed

- Command frontmatter used `allowed_tools`, which Claude Code ignores.
- `/sentinel logs` shows the newest daily log, even on a day without one, and reads the log files on Linux.

### Security

- The text of DMs and bot tokens are no longer passed on command lines, where other users of the machine could read them (`add-bot` still accepts a token argument typed by hand).
- Runtime files that hold tokens or messages are readable only by their owner, and the installer creates every state directory (`locks`, `logs`, `personalities`, `run`) private.
- Removing `owner_id` from `bots.json` revokes that owner without a restart.
- The approval hook blocks the tool call when Discord cannot be reached, and also covers file edits. Its request names the matched keyword and says when a long command is cut.
- Commands pre-approve only narrow, read-only tools, and no longer read `bots.json`.
- Tokens are redacted from daemon logs, log files are private, and daily daemon logs older than 30 days are deleted.
- Bot names are validated.

## [1.2.4] - 2026-12-01

### Added

- Per-bot `effort`.
- The install, uninstall, add-bot and remove-bot scripts honour `SENTINEL_DIR`.

## [1.2.3] - 2026-11-26

- Only the configured owner's DMs start a session; exact `screen` name matching; the spawn script writes the lock.
- Registry, restart and permission fixes; `/configure` added; tests run in CI.

## [1.2.2] - 2026-11-09

- Per-bot `model`; first-run install fixes; a bot with no saved conversation starts fresh instead of failing.
- First tests; the daemon logs how each session was launched.

## [1.2.1] - 2026-05-22

- Idle presence is restored after gateway reconnects.

## [1.2.0] - 2026-05-13

- Auto-sync picks the plugin version by SemVer and refuses to downgrade.

## [1.1.0] - 2026-05-12

- Auto-recovery from the usage-limit prompt; auto-sync from the plugin cache.
- Bounded gateway reclaim retries and more diagnostic logging.

## [1.0.0] - 2026-04-13

- Initial release. Linux (systemd) support, `/sleep`, personalities and the opt-in session timeout followed under the same version.
