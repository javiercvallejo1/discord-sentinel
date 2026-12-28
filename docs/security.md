# Permissions and security

- **Only your DMs wake a bot.** DMs from anyone other than `owner_id` are ignored, as are server channels and other bots. The other thing that wakes it is a [note](notes.md) left on this computer by something running under your user account. During a session, the Discord channel plugin's allowlist, which the daemon creates with your ID, decides who can talk to it.
- **The default is full access.** `permission_mode` defaults to `bypass`, which runs Claude Code with `--dangerously-skip-permissions`: a bot can do anything your account can do, in that project and beyond it. Protect your Discord account accordingly.
- **Other modes ask you.** With `auto`, `acceptEdits`, `manual`, `dontAsk` or `plan`, the session runs in that Claude Code permission mode, and permission prompts reach your DM as **Allow / Deny** buttons through the official Discord channel plugin. This needs Claude Code 2.1.234 or later.
- **Tokens** are stored in `bots.json` (mode 0600) and copied into each bot's channel `.env` and spawn script, readable only by you. The daemon redacts them from its logs.
- **Nothing secret on command lines.** The text of your DMs and your bot tokens are never passed on a command line, where other users of the machine could read them (the `add-bot` script still accepts a token as an argument if you type it that way yourself, and so does `note` with its text: give `-` and pass private text on standard input). A token you paste into the chat is part of that conversation's transcript.
- **No global hooks.** The plugin attaches hooks only to the sessions the daemon starts. It runs nothing in your other Claude Code sessions.

## Approval hook

Setting `approval_channel` makes risky actions wait for your 👍 or 👎 reaction in Discord: shell commands matching keywords such as `git push`, `rm -rf`, `force` or `delete from`, and writes or edits to files such as `.env`, credentials, settings or SSH files. With no answer in 120 seconds, or if Discord cannot be reached, the action is blocked.

It is a **tripwire for `bypass` mode, not a sandbox**: it matches text, and a command written another way gets through. For real control, use another `permission_mode`.

To find the channel ID, enable Developer Mode, right-click your DM with the bot and copy its ID.

## Trusting the project folder

Claude Code asks you to trust a folder before working in it, even in `bypass` mode, and a bot cannot answer that prompt. Do one of these:

- Put the bot's project inside a folder you already use with Claude Code; a new subfolder of a trusted folder is not prompted.
- Run `claude` in the project folder once and accept the prompt.

If a bot hits the prompt anyway, the daemon ends the session and DMs you. The same goes for every folder in a bot's [`projects`](settings.md#one-bot-several-projects).

## Sessions you take from Discord

`/sessions` and `/take` send text from your own sessions to Discord: names, folders, and the start or end of what a session said. Anyone who reads that DM sees it. The commands work only for the owner in `bots.json`. Text from another session is only ever sent to Discord (cut, with no mention resolved, so `@everyone` pings no one), never written to a log, a command line or a shell; the session name is shown to the bot as a quoted string. Session ids and folders are checked before use.

A bot on a copy never has looser permissions than the original: it takes the stricter of that session's mode and its own. The one thing it may always do there is use its Discord messages (reply, react, edit, read back), or every answer would wait for your permission. A `bypass` bot taking a session in `default` mode asks for permissions, and with no one at the screen a question waits; see `approval_channel` above. The copy runs in the original's folder with the bot's own plugins and personality. The sentinel tells the bot of no file that starts or ends a take: it acts on your command, whose sender it checks. As with the other commands, that is no barrier against a `bypass` session, which can write any file you can, the sentinel's own included.
