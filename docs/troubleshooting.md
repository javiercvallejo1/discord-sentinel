# When a bot is silent

**Run `/doctor` first.** Add `--online` to check the bot tokens.

| Symptom | Check |
|---|---|
| Online but ignores your DM | `_config.owner_id` is your ID; **Message Content Intent** is enabled; you share a server with the bot. |
| Offline | `/sentinel status`, then `/sentinel start`. |
| Woke up but never answers | Look at the session (below). |
| Approval hook never asks | `approval_channel` is set; it applies from the next session. |
| A note has not arrived | `/notes`: is it still pending and due? An awake bot gets it in its running session; if the line cannot be typed there (you are attached, or a dialog is open), after 10 minutes and a minute of being idle. |
| Your other sessions' messages never reach it | Set [`session_messages`](other-sessions.md). |

## Messages the bot sends you

| The message says | What to do |
|---|---|
| Waking… I'll answer your message | Nothing; wait. |
| Still settling from its last session | Send your message again in a few seconds. |
| Exited before answering your message | Run `/doctor`, then DM the bot again. |
| Blocked by the workspace-trust prompt (session ended) | [Trust the folder](security.md#trusting-the-project-folder), then DM the bot again. |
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

## Look at a session

```bash
screen -r claude-agent-1    # claude-<bot>
```

Detach with **Ctrl-A** then **D**. This leaves the session running.

On Windows each session has a window of its own, titled `claude-agent-1`. Minimize it; closing it ends the session.

## Logs and files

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
| Service (Windows) | `discord-sentinel.cmd` in the Startup folder (`shell:startup`) |
| Service (macOS) | `~/Library/LaunchAgents/com.claude.discord-sentinel.plist` |
| Service (Linux) | `~/.config/systemd/user/claude-discord-sentinel.service` |
