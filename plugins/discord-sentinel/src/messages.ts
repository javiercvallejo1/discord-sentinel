// The text the owner reads, in one place.

// ── Owner-facing copy ──────────────────────────────────────────────────────────
export const MESSAGES: Record<string, string> = {
  wake_ack: "Waking **{label}**… I'll answer your message as soon as I'm up.\n\nSend **/sleep** to end the session.",
  rate_limit_prompt: "⚠️ **{label}** hit Claude's usage limit and the session was stuck on the limit prompt. I ended it and the bot is idle again. DM it once the limit resets and it resumes the same conversation.",
  failure_rate_limit: "⚠️ **{label}**: a turn failed because of Claude's usage limit. The session is still up; DM again once the limit resets.",
  failure_authentication_failed: '⚠️ **{label}**: Claude Code reported an authentication failure. I ended the session; DM the bot again to start one with fresh credentials. If it keeps failing, run `claude` in a terminal and log in.',
  failure_billing_error: '⚠️ **{label}**: a turn failed with a billing error from Claude. Check your plan or API credits.',
  failure_model_not_found: '⚠️ **{label}**: the configured model `{model}` was not found. Fix "model" in bots.json; it applies from the next session.',
  trust_prompt: "⚠️ **{label}** is blocked by Claude Code's workspace-trust prompt for `{project}`. I ended the session. Open a terminal, run `claude` in that folder once, accept the prompt, then DM the bot again.",
  not_ready: '⚠️ **{label}** was started 2 minutes ago but has not reported ready. It may be waiting on a prompt: attach with `screen -r claude-{bot}` to look.',
  wake_lost: '⚠️ **{label}** exited before answering your message. Run /doctor, then DM the bot again.',
  new_done: "**{label}** will start a new conversation with your next message. The previous one is kept on disk and the bot's memory files are untouched.",
  command_failed: '⚠️ **{label}**: that command failed. The daemon log says why.',
  already_idle: '**{label}** is already asleep. Send any message to wake it.',
  new_failed: '⚠️ **{label}** could not start a new conversation: its saved conversation file could not be replaced. Nothing changed. Run /doctor.',
  continue_done: '**{label}** will pick up the conversation last used {when} in `{path}` with your next message. The one it had is kept on disk.',
  continue_none: '**{label}** found no other conversation in `{path}`. Nothing changed.',
  continue_failed: '⚠️ **{label}** could not change conversation: its saved conversation file could not be replaced. Nothing changed. Run /doctor.',
  project_switched: '**{label}** now works in **{project}** (`{path}`). {conversation}',
  project_list: '**{label}** is working in **{project}** (`{path}`). Projects: {names}. Send **/project <name>** to switch.',
  project_unknown: '**{label}** has no project named **{name}**. Projects: {names}.',
  project_none: '**{label}** has one project folder, `{path}`. More can be added with /configure.',
  project_missing: '⚠️ **{label}** cannot start: the folder of its project **{project}** (`{path}`) does not exist. Restore the folder, or send **/project default** to go back to its main folder.',
  project_removed: '**{label}** went back to its main folder: its project **{project}** is no longer configured. Its conversation there is kept; add the project again and send **/project {project}** to return to it.',
  project_failed: '⚠️ **{label}** could not switch to **{project}**: {reason}. It is still working in **{current}**.',
  wake_cooldown: 'One moment: **{label}** is still settling from its last session. Send that again in a few seconds.',
  failure_other: '⚠️ **{label}**: a turn failed ({type}). The session is still up; send your message again.',
  failure_exited: '⚠️ **{label}**: a turn failed ({type}) and the session has ended. DM the bot again.',
  failure_account: '⚠️ **{label}**: Claude rejected the account ({type}). I ended the session. Check your Claude account, then DM the bot again.',
  sync_failed: '⚠️ Discord Sentinel could not update to v{version} and is still running the previous version. Run /doctor.',
  reconcile_failed: '⚠️ Discord Sentinel could not reinstall its dependencies. Run /doctor.',
  sync_done: '🔄 Discord Sentinel updated to v{version}. Restarting to load it.',
  note_wake: '🔔 **{label}** is waking up for {what}.',
  note_wake_lost: '⚠️ **{label}** did not get through {what}. Nothing is lost: it will try again.',
  note_given_up: '⚠️ **{label}** did not get through a note in 3 tries. The note was set aside as {name} in its notes folder.',
  note_repeat_given_up: '⚠️ **{label}** did not get through a repeating note in 3 tries: {what}\nIt is due again {when}.',
  note_waiting: '⏳ **{label}** has not taken {what}, due more than 30 minutes ago. It is waiting. Send **/sleep** to end the session: what is waiting then wakes the bot.',
  notes_held: '⚠️ **{label}** has notes due, but it has reached its limit of wakes for notes (6 an hour, 24 a day). They are kept and will be delivered later. /notes lists them.',
  notes_list: '**{label}** has {n} pending:',
  notes_none: '**{label}** has no notes pending.',
  notes_cleared: 'Cancelled {n} pending notes of **{label}**.',
  model_usage: '**{label}** uses {current}. Send **/model <name>**: fable, opus, sonnet or haiku (each also with [1m]), opusplan, a full claude-… id, or default.',
  model_invalid: '**{label}** knows no model **{value}**. Send **/model <name>**: fable, opus, sonnet or haiku (each also with [1m]), opusplan, a full claude-… id, or default.',
  effort_usage: '**{label}** uses {current}. Send **/effort <level>**: low, medium, high, xhigh, max or default.',
  effort_invalid: '**{label}** knows no effort level **{value}**. Send **/effort <level>**: low, medium, high, xhigh, max or default.',
  setting_same: '**{label}** already uses {setting}. Nothing changed.',
  setting_saved: '**{label}**: saved {changes}. Your next message uses it.',
  setting_applied: "**{label}**: saved {changes}. I'm asleep now; your next message uses it{where}.",
  setting_later: '**{label}**: saved {changes}. It applies when its session next starts; send **/sleep** to end it now.',
  setting_failed: '⚠️ **{label}** could not save that to bots.json. Nothing was changed. Run /doctor.',
  // Claude Code's size after compacting leaves out what every session loads: the next context is 2 to 3 times it.
  compact_done: '**{label}** compacted its conversation. It was at {before} of context; the conversation now takes {after}, plus the instructions and tools every session loads.',
  compact_done_unsized: '**{label}** compacted its conversation.',
  compact_asleep: '**{label}** is asleep, nothing done: Claude Code compacts long conversations by itself.',
  compact_words: '**{label}**: **/compact** takes no words. Nothing was done.',
  goal_set: '**{label}**: goal set.',
  goal_cleared: '**{label}**: goal cleared.',
  goal_none: '**{label}** has no goal.',
  goal_asleep_clear: '**{label}** is asleep and its goal is still set: it carries on at the next message. Send **/goal clear** then.',
  goal_too_long: '**{label}**: a goal can be at most about {max} characters (emoji and other wide ones count twice). Send the details as a normal message first, then /goal with a short line.',
  command_replaced: '**{label}**: your earlier {command} had not taken effect; the newer command replaces it.',
  command_busy: '**{label}** is still waiting for your {command} to take effect. Send that again after it.',
  command_unconfirmed: '⚠️ **{label}**: {command} was typed 10 minutes ago, but nothing shows that it took effect.',
  command_not_typed: '⚠️ **{label}**: {command} could not be typed into its session for 10 minutes. It was not done.',
  sessions_header: '**Your open sessions** that wait for you, then those at work:',
  sessions_footer: 'Send **/take <number>** to carry on with one of them here.',
  sessions_none: 'No session of yours is open on this computer.',
  sessions_unavailable: "⚠️ I could not list your sessions: this version of Claude Code does not answer `claude agents`. Update Claude Code and try again.",
  watch_on: "I will tell you here when one of your sessions waits for you: idle or asking something for 2 minutes. Only one bot does this at a time. **/sessions off** ends it.",
  watch_moved: 'It was on with **{other}**.',
  watch_off: 'Done: I will not tell you when a session waits any more.',
  watch_off_none: 'It was not on.',
  take_usage: 'Send **/take <number>** with a number from **/sessions**, and more words after it to hand them over at once. **/take last** goes back to the copy this bot came back from.',
  take_no_list: 'Send **/sessions** first: the numbers are those of the list I sent you, and I have none from the last hour.',
  take_unknown_number: 'There is no number {n} in the list I sent. Send **/sessions** for a new one.',
  take_gone: 'That session is not open any more, or has no conversation to copy. Send **/sessions** for a new list.',
  take_busy: 'That session is still working. Take it when it waits for you: **/sessions on** tells you.',
  take_taken: 'That session is already taken by **{bot}**. Send **/back** to that bot first.',
  take_already: '**{label}** is on a copy of a session already. Send **/back** first.',
  take_raced: '**{label}** started something meanwhile. Send that again.',
  take_failed: '⚠️ **{label}** could not take that session: its saved conversation files could not be updated. Nothing changed. Run /doctor.',
  take_later: '**{label}** is at work. It switches when the current work is done.{text}',
  take_later_text: ' The words after the command are not carried over: send them again then.',
  take_text_dropped: 'The words after the command were not passed on: send them as your next message.',
  take_expired: '⚠️ **{label}** did not finish its work within 10 minutes, so nothing was switched. Send the command again when it is done.',
  take_unavailable: '⚠️ I could not look at your sessions: this version of Claude Code does not answer `claude agents`. Update Claude Code and try again.',
  take_last_none: 'There is no copy to go back to: it was never used, or its conversation is gone. Send **/sessions**.',
  take_lost: '⚠️ **{label}** could not open its copy of **{name}**: the session, its folder or its conversation is gone, or it would not start. The bot is back on its own conversation and your message was not passed on. Send **/sessions** for a new list.',
  take_left: 'Left the copy of **{name}**.{last}',
  take_left_last: ' **/take last** goes back to it.',
  take_done_tail: 'Your next message carries on with a copy of it here. The session at your desk stays as it is. **/back** returns to my own conversation.',
  back_none: '**{label}** is not on a copy of a session.',
  back_failed: '⚠️ **{label}** could not go back: its saved conversation files could not be updated. Nothing changed. Run /doctor.',
  back_done: '**{label}** is back on its own conversation. {conversation}',
  back_copy: 'The copy is session `{id}`: at your desk send `/resume {id}` in the terminal of that session, or run `claude --resume {id}` in `{folder}`.',
  command_lost: '⚠️ **{label}**: the session ended before {command} took effect. It was not done.',
}

/** The copy for `key`, with each {name} replaced by vars[name]. */
export function renderMessage(key: string, vars: Record<string, string>): string {
  return (MESSAGES[key] ?? key).replace(/\{(\w+)\}/g, (placeholder, name) => vars[name] ?? placeholder)
}

/** How long ago, for a message: whole minutes, hours or days, rounded down. */
export function agoText(ms: number): string {
  return `${spanText(ms)} ago`
}

/** How long, for a message: whole minutes, hours or days, rounded down. */
export function spanText(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'less than a minute'
  const [count, unit] = minutes < 60 ? [minutes, 'minute']
    : minutes < 24 * 60 ? [Math.floor(minutes / 60), 'hour']
    : [Math.floor(minutes / (24 * 60)), 'day']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}
