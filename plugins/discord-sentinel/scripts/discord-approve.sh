#!/bin/bash
#
# Discord Approval Hook for Claude Code
#
# PreToolUse hook that sends dangerous commands to Discord for approval.
# The user reacts with thumbs up to approve or thumbs down to reject.
#
# Environment variables (set in spawn wrapper when approval is enabled):
#   DISCORD_APPROVE_BOT_TOKEN  — Bot token for sending messages
#   DISCORD_APPROVE_CHANNEL_ID — DM channel ID to send approval requests to
#   DISCORD_APPROVE_USER_ID    — Your Discord user ID (for checking reactions)
#   DISCORD_APPROVE_TIMEOUT    — Timeout in seconds (default: 120, at most 240)
#   DISCORD_APPROVE_POLL_INTERVAL — Seconds between reaction checks (default: 3,
#                                at most 10)
#
# The generated settings give this hook a 300-second timeout, and a hook that
# Claude Code times out does not block. So the script must answer first: waiting
# ends 240 s after it starts, and the last round of requests (10 s each at most)
# finishes well within the remaining minute.
#
# Exit codes:
#   0 = approved, or no approval needed (tool runs)
#   2 = rejected, timed out, or approval could not be obtained (tool blocked,
#       the reason on stderr goes to Claude)
#
# Once configured the hook fails closed. Claude Code lets the tool run on any
# exit code other than 2, so every unexpected exit is turned into 2.

set -euo pipefail

# Bash counts seconds since start in SECONDS, unless the environment seeds it.
SECONDS=0
MAX_WAIT=240
MAX_POLL_INTERVAL=10

# ── Configuration ───────────────────────────────────────────────────────────
BOT_TOKEN="${DISCORD_APPROVE_BOT_TOKEN:-}"
CHANNEL_ID="${DISCORD_APPROVE_CHANNEL_ID:-}"
USER_ID="${DISCORD_APPROVE_USER_ID:-}"
TIMEOUT="${DISCORD_APPROVE_TIMEOUT:-120}"
POLL_INTERVAL="${DISCORD_APPROVE_POLL_INTERVAL:-3}"
# Zero or junk would keep the elapsed time from ever reaching the timeout.
[[ "$POLL_INTERVAL" =~ ^[1-9][0-9]*$ ]] || POLL_INTERVAL=3
# The length test comes first: [ -gt ] fails on numbers too big for the shell.
if [ ${#POLL_INTERVAL} -gt 3 ] || [ "$POLL_INTERVAL" -gt "$MAX_POLL_INTERVAL" ]; then
  POLL_INTERVAL=$MAX_POLL_INTERVAL
fi

if [ -z "$BOT_TOKEN" ] || [ -z "$CHANNEL_ID" ] || [ -z "$USER_ID" ]; then
  exit 0
fi

# ── Fail closed from here on ────────────────────────────────────────────────
ALLOWED=false

trap '[ "$ALLOWED" = "true" ] || exit 2' EXIT

allow() {
  ALLOWED=true
  exit 0
}

block() {
  echo "Discord approval hook: $1, so this tool call is blocked." >&2
  exit 2
}

command -v jq >/dev/null 2>&1 || block "jq is not installed"

# ── Read hook input from stdin ──────────────────────────────────────────────
INPUT=$(cat) || block "the hook input could not be read"

# Print the string at jq path $1 of the hook input; fail if it is not a string.
input_string() {
  jq -r "($1) | if type == \"string\" then . else error(\"not a string\") end" <<<"$INPUT" 2>/dev/null
}

TOOL_NAME=$(input_string '.tool_name') || block "the hook input is not valid"
[ -n "$TOOL_NAME" ] || block "the hook input is not valid"

# ── The bot's own control commands ──────────────────────────────────────────
# bot-hook.sh tells the model to run exactly one command to go to sleep, one to
# start a new conversation and one to continue another. Their paths and the bot name may contain a keyword
# below, so those exact strings are exempt. Never a pattern. The same holds for
# the note commands, where only the time and the quoted text vary.

# $1 as one single-quoted shell word. Keep identical to bot-hook.sh.
shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# True when $2 is a line of the file $1, a name that is allowed to become a command,
# and the file is one this script can trust to say so. The daemon writes the file,
# but its content is treated as hostile: only an ordinary readable file, of a size
# that holds no cut name and with no NUL byte, and only an exact whole line.
is_listed_project() {
  local LC_ALL=C
  local list="$1" name="$2" bytes
  local re='^[a-z0-9][a-z0-9_-]{0,31}$'
  [[ "$name" =~ $re ]] || return 1
  [ -f "$list" ] && [ -r "$list" ] || return 1
  bytes="$(wc -c <"$list" 2>/dev/null)" || return 1
  [ "$((bytes))" -le 65536 ] || return 1
  [ "$(tr -d '\0' <"$list" 2>/dev/null | wc -c)" -eq "$((bytes))" ] || return 1
  grep -qxF -- "$name" "$list" 2>/dev/null
}

# Set TRIMMED to $1 without surrounding whitespace. Only what the shell skips:
# space, tab and newline. \r, \f and \v are part of a word for bash, so a command
# that has one is a different command.
trim_blanks() {
  TRIMMED="$1"
  while :; do
    case "$TRIMMED" in
      ' '* | $'\t'* | $'\n'*) TRIMMED="${TRIMMED#?}" ;;
      *) break ;;
    esac
  done
  while :; do
    case "$TRIMMED" in
      *' ' | *$'\t' | *$'\n') TRIMMED="${TRIMMED%?}" ;;
      *) break ;;
    esac
  done
}

# True when $1 is a <when> that note takes: now, +<N>m|h|d up to 30 days, H:MM or HH:MM.
is_note_time() {
  local LC_ALL=C
  local relative='^\+([1-9][0-9]{0,4})([mhd])$'
  local clock='^([01]?[0-9]|2[0-3]):[0-5][0-9]$'
  local limit
  if [ "$1" = "now" ] || [[ "$1" =~ $clock ]]; then
    return 0
  fi
  [[ "$1" =~ $relative ]] || return 1
  case "${BASH_REMATCH[2]}" in
    m) limit=43200 ;;
    h) limit=720 ;;
    d) limit=30 ;;
  esac
  [ "${BASH_REMATCH[1]}" -le "$limit" ]
}

# True only if $1, without surrounding whitespace, is one of the three note
# commands bot-hook.sh tells this bot about: list, cancel all, or a follow-up
# whose time and text are each one single-quoted word. The whole string is
# accounted for: the text cannot end its quotes, and nothing may follow it.
is_own_note_command() {
  local LC_ALL=C
  local bot="${DISCORD_BOT_NAME:-}" name_re='^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
  local dir prefix rest when every text q="'"
  [[ "$bot" =~ $name_re ]] || return 1
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || return 1
  [ -n "$dir" ] || return 1
  prefix="$(shell_quote "${dir}/note") $(shell_quote "$bot") "
  # 2000 characters of text are at most 8000 bytes; anything longer is refused by
  # note anyway, and trimming a very long string is slow.
  [ ${#1} -le $((${#prefix} + 9000)) ] || return 1
  trim_blanks "$1"
  case "$TRIMMED" in
    "$prefix"*) rest="${TRIMMED#"$prefix"}" ;;
    *) return 1 ;;
  esac
  if [ "$rest" = "--list" ] || [ "$rest" = "--cancel all" ]; then
    return 0
  fi
  local re="^${q}([^${q}]*)${q} --from-bot( --every (day|weekday))? ${q}([^${q}]+)${q}\$"
  [[ "$rest" =~ $re ]] || return 1
  when="${BASH_REMATCH[1]}"
  every="${BASH_REMATCH[2]}"
  text="${BASH_REMATCH[4]}"
  case "$text" in
    *\\* | *'`'* | *'$'*) return 1 ;;
  esac
  [[ "$text" =~ [[:cntrl:]] ]] && return 1
  # A repeating note takes a time of day only.
  [ -z "$every" ] || [[ "$when" == *:* ]] || return 1
  is_note_time "$when"
}

# True only if $1, without surrounding whitespace, is one of this bot's control
# commands: touch '<sentinel dir>/run/<bot>/sleep', '.../new' or '.../continue', or
# '.../switch/<name>' for a project the bot lists in run/<bot>/projects.txt.
is_own_control_command() {
  local LC_ALL=C
  local bot="${DISCORD_BOT_NAME:-}" name_re='^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
  local dir expected word command="$1"
  [[ "$bot" =~ $name_re ]] || return 1
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || return 1
  [ -n "$dir" ] || return 1
  # Trimming a very long string is slow, and it cannot be one of these anyway.
  # The margin below covers the other words.
  expected="touch $(shell_quote "${dir}/run/${bot}/sleep")"
  [ ${#command} -le $((${#expected} + 256)) ] || return 1
  trim_blanks "$command"
  command="$TRIMMED"
  for word in sleep new continue; do
    expected="touch $(shell_quote "${dir}/run/${bot}/${word}")"
    if [ "$command" = "$expected" ]; then
      return 0
    fi
  done

  # The command has to be the prefix a switch command has for this bot, then a
  # name, then the closing quote: cut that apart, and rebuild it to compare.
  local probe prefix name
  probe="touch $(shell_quote "${dir}/run/${bot}/switch/x")"
  prefix="${probe%"x'"}"
  case "$command" in
    "$prefix"*"'") ;;
    *) return 1 ;;
  esac
  name="${command#"$prefix"}"
  name="${name%"'"}"
  is_listed_project "${dir}/run/${bot}/projects.txt" "$name" || return 1
  [ "$command" = "${prefix}${name}'" ]
}

# ── Define which tools need approval ────────────────────────────────────────
# Matched with [[ =~ ]] rather than a pipe into grep -q: under pipefail an early
# grep match on a long command reads as "no match".
DANGEROUS_COMMAND='(git push|git reset --hard|rm -rf|drop table|delete from|force|--no-verify|shutdown|reboot)'
SENSITIVE_PATH='(\.env|credentials|settings\.json|\.ssh|\.gitignore)'
NEEDS_APPROVAL=false
MATCHED=""
CMD=""
FILE=""

case "$TOOL_NAME" in
  Bash)
    CMD=$(input_string '.tool_input.command') || block "the Bash command could not be read"
    if is_own_control_command "$CMD" || is_own_note_command "$CMD"; then
      allow
    fi
    shopt -s nocasematch
    if [[ "$CMD" =~ $DANGEROUS_COMMAND ]]; then
      NEEDS_APPROVAL=true
      MATCHED="${BASH_REMATCH[0]}"
    fi
    shopt -u nocasematch
    ;;
  Write | Edit | MultiEdit | NotebookEdit)
    FILE=$(input_string '.tool_input.file_path // .tool_input.notebook_path') ||
      block "the file path could not be read"
    shopt -s nocasematch
    if [[ "$FILE" =~ $SENSITIVE_PATH ]]; then
      NEEDS_APPROVAL=true
      MATCHED="${BASH_REMATCH[0]}"
    fi
    shopt -u nocasematch
    ;;
esac

if [ "$NEEDS_APPROVAL" != "true" ]; then
  allow
fi

[[ "$TIMEOUT" =~ ^(0|[1-9][0-9]*)$ ]] || block "DISCORD_APPROVE_TIMEOUT is not a number"
if [ ${#TIMEOUT} -gt 3 ] || [ "$TIMEOUT" -gt "$MAX_WAIT" ]; then
  TIMEOUT=$MAX_WAIT
fi

# ── Format the approval message ─────────────────────────────────────────────
case "$TOOL_NAME" in
  Bash)
    # The keyword may sit past the cut, so it is named above the command.
    CUT_NOTE=""
    if [ ${#CMD} -gt 500 ]; then
      CUT_NOTE=$'\n'"(Cut: showing the first 500 of ${#CMD} characters.)"
      CMD="${CMD:0:500}..."
    fi
    DISPLAY=$'**Tool:** `Bash`\n**Matched:** `'"${MATCHED}"$'`\n**Command:**\n```\n'"${CMD}"$'\n```'"${CUT_NOTE}"
    ;;
  *)
    DISPLAY=$'**Tool:** `'"${TOOL_NAME}"$'`\n**Matched:** `'"${MATCHED}"$'`\n**File:** `'"${FILE}"'`'
    ;;
esac

MESSAGE_BODY=$(jq -n --arg display "$DISPLAY" --arg timeout "$TIMEOUT" \
  '{content: ("**Approval Required**\n\n" + $display + "\n\nReact thumbs up to **approve** or thumbs down to **reject**\nAuto-rejects in " + $timeout + "s")}')

# ── Send the approval request ───────────────────────────────────────────────
API="https://discord.com/api/v10"

# The token reaches curl in a config line on stdin, never on its command line.
# The characters refused here could change the meaning of that line.
TOKEN_RE='^[^[:space:]"\\]+$'
[[ "$BOT_TOKEN" =~ $TOKEN_RE ]] || block "the bot token is malformed"

# Every request is bounded: a hook that hangs until Claude Code gives up on it
# does not block the tool.
discord() {
  curl -s --connect-timeout 5 --max-time 10 --config - "$@" \
    < <(printf 'header = "Authorization: Bot %s"\n' "$BOT_TOKEN")
}

# Rewrite the request message to show the outcome. Cosmetic: never changes it.
mark_request() {
  local body
  body=$(jq -n --arg title "$1" --arg display "$DISPLAY" '{content: ($title + "\n\n" + $display)}') || return 0
  discord -X PATCH "${API}/channels/${CHANNEL_ID}/messages/${MESSAGE_ID}" \
    -H "Content-Type: application/json" -d "$body" >/dev/null 2>&1 || true
}

# True only if the reaction list for emoji $1 is an array that contains the user.
user_reacted() {
  local users
  users=$(discord "${API}/channels/${CHANNEL_ID}/messages/${MESSAGE_ID}/reactions/$1" 2>/dev/null) || return 1
  # -s with an explicit length: jq 1.6 reports success for empty input otherwise.
  jq -es --arg id "$USER_ID" \
    'length == 1 and (.[0] | type == "array" and any(.[]; type == "object" and .id == $id))' \
    <<<"$users" >/dev/null 2>&1
}

SEND_FAILED="the approval request could not be sent"

RESPONSE=$(discord -X POST "${API}/channels/${CHANNEL_ID}/messages" \
  -H "Content-Type: application/json" \
  -d "$MESSAGE_BODY") || block "$SEND_FAILED"

MESSAGE_ID=$(jq -r '.id // empty' <<<"$RESPONSE" 2>/dev/null) || block "$SEND_FAILED"
[[ "$MESSAGE_ID" =~ ^[0-9]+$ ]] || block "$SEND_FAILED"

# ── Add reaction options ────────────────────────────────────────────────────
for EMOJI in %F0%9F%91%8D %F0%9F%91%8E; do
  discord -X PUT "${API}/channels/${CHANNEL_ID}/messages/${MESSAGE_ID}/reactions/${EMOJI}/@me" \
    -H "Content-Length: 0" >/dev/null 2>&1 || true
done

# ── Poll for user reaction ──────────────────────────────────────────────────
# ELAPSED counts the waits; the wall-clock deadline also counts slow requests, so
# the hook cannot run long enough for Claude Code to give up on it.
ELAPSED=0
DEADLINE=$((SECONDS + TIMEOUT))
# Time already spent sending the request counts against the overall limit.
[ "$DEADLINE" -le "$MAX_WAIT" ] || DEADLINE=$MAX_WAIT

while [ "$ELAPSED" -lt "$TIMEOUT" ] && [ "$SECONDS" -le "$DEADLINE" ]; do
  sleep "$POLL_INTERVAL"
  ELAPSED=$((ELAPSED + POLL_INTERVAL))

  if user_reacted %F0%9F%91%8D; then
    mark_request "**Approved**"
    allow
  fi

  if user_reacted %F0%9F%91%8E; then
    mark_request "**Rejected**"
    block "the user rejected it on Discord"
  fi
done

mark_request "**Timed out** (${TIMEOUT}s)"
block "approval timed out after ${TIMEOUT}s"
