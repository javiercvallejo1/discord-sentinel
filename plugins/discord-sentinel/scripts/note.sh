#!/bin/bash
#
# note — Leave a note for a bot. A due note wakes it.
#
# Usage:
#   note <bot> <when> [--from-bot] [--origin <label>] [--every day|weekday] <text>...
#   note <bot> <when> [--from-bot] [--origin <label>] -      text on stdin
#   note <bot> --list
#   note <bot> --cancel <id>|all
#
# <when>: now, +<N>m, +<N>h, +<N>d (up to 30 days ahead), H:MM or HH:MM (local time:
# today when still ahead, now when it passed less than 2 minutes ago, else tomorrow).
# --every, with H:MM or HH:MM only, makes it repeat: every day, or Monday to Friday,
# first at the next such time.
#
# One file per note, run/<bot>/notes/<id>.json. Needs jq; no network, and the
# daemon does not have to be running.
#
# Exit codes: 0 done, 1 bots.json or the file system, 2 a bad argument, 3 the bot
# already has 20 notes pending.

set -euo pipefail

# The install to act on: $SENTINEL_DIR when non-empty, else this script's own
# directory when it holds sentinel.ts (the deployed copy), else the default.
# $1 is the script's directory. The same function is in add-bot, remove-bot,
# uninstall and doctor.
resolve_sentinel_dir() {
  local dir="${SENTINEL_DIR:-}"
  if [ -z "$dir" ]; then
    if [ -f "$1/sentinel.ts" ]; then
      dir="$1"
    else
      dir="${HOME}/.claude/discord-sentinel"
    fi
  fi
  case "$dir" in
    /*) ;;
    *) dir="${PWD}/${dir}" ;;
  esac
  printf '%s\n' "$dir"
}
SENTINEL_DIR="$(resolve_sentinel_dir "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")"
BOTS_FILE="${SENTINEL_DIR}/bots.json"

MAX_PENDING=20
MAX_TEXT=2000
MAX_AHEAD_MS=2592000000
# jq filter: true for a string that is a valid bot name.
JQ_VALID_NAME='((test("[^A-Za-z0-9_-]") | not) and test("^[A-Za-z0-9]") and length <= 64)'
USAGE="Usage: note <bot> <now|+Nm|+Nh|+Nd|HH:MM> [--from-bot] [--origin <label>] [--every day|weekday] <text>|-, note <bot> --list, note <bot> --cancel <id>|all"

# fail <exit code> <one line>
fail() {
  printf '%s\n' "${2//[[:cntrl:]]/ }" >&2
  exit "$1"
}

# The daemon, the hooks and doctor use the same rule.
valid_bot_name() {
  local LC_ALL=C
  local re='^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
  [[ "$1" =~ $re ]]
}

# jq definitions for note texts. "clean" is the cleaning of a note's text: one
# kind of line break, no other control characters except tab, trimmed. The same
# function is in note and doctor.
note_jq_defs() {
  printf '%s' '
    def clean:
      def blank: . == 9 or . == 10 or . == 32 or . == 160 or . == 5760 or (. >= 8192 and . <= 8202)
        or . == 8239 or . == 8287 or . == 12288 or . == 65279;
      split("\r\n") | join("\n") | split("\r") | join("\n")
      | split(" ") | join("\n") | split(" ") | join("\n")
      | explode | map(select(. == 9 or . == 10 or (. >= 32 and . != 127)))
      | . as $c
      | (first(range(0; length) | select($c[.] | blank | not)) // null) as $from
      | if $from == null then ""
        else first(range(length - 1; -1; -1) | select($c[.] | blank | not)) as $to
          | $c[$from:$to + 1] | implode
        end;
  '
}

# Print the note in file $1 as one line of JSON, its text cleaned; fail when the
# file is not a note. The same function is in note and doctor.
read_note() {
  local LC_ALL=C
  local file="$1" name bytes
  local re='^[0-9]{13}-[0-9a-f]{8}\.json$'
  name="${file##*/}"
  [[ "$name" =~ $re ]] || return 1
  [ -f "$file" ] && [ ! -L "$file" ] && [ -r "$file" ] || return 1
  bytes="$(wc -c <"$file" 2>/dev/null)" || return 1
  [ "$((bytes))" -le 65536 ] || return 1
  jq -ces --arg id "${name%.json}" "$(note_jq_defs)"'
    def time: type == "number" and . == floor and . >= 0 and . <= 253402300799999;
    select(length == 1) | .[0]
    | select(type == "object" and ((keys - ["every"]) == ["created", "due", "from", "id", "origin", "text"]))
    | select((has("every") | not) or ((.every | type) == "string"
        and (.every | test("\\A(day|weekday) ([01][0-9]|2[0-3]):[0-5][0-9]\\z"))))
    | select(.id == $id and (.due | time) and (.created | time)
        and (.from == "bot" or .from == "local")
        and (.origin | type) == "string" and (.text | type) == "string")
    | .text |= clean
    | select((.text | length) >= 1 and (.text | length) <= 2000)
    | if .origin | test("\\A[A-Za-z0-9._ -]{0,40}\\z") then . else .origin = "" end
    | {id, due, created, from, origin, text} + (if has("every") then {every} else {} end)
  ' "$file" 2>/dev/null
}

# The bot's pending notes, one line of JSON each, in no particular order.
pending_notes() {
  local file
  for file in "${NOTES_DIR}"/*.json; do
    read_note "$file" || true
  done
}

list_notes() {
  local notes
  notes="$(pending_notes)"
  if [ -z "$notes" ]; then
    printf 'No notes pending for %s.\n' "$BOT"
    return
  fi
  jq -rs 'sort_by(.due, .id)[]
    | (if .from == "bot" then "its own follow-up"
       elif .origin == "" then "this computer"
       else "this computer (\(.origin))" end) as $who
    | (if .every then ", every \(.every | split(" ")[0])" else "" end) as $repeats
    | "\(.id)  \(.due / 1000 | floor | strflocaltime("%Y-%m-%d %H:%M"))\($repeats)  \($who)  \(.text[0:80] | split("\n") | join(" "))"
  ' <<<"$notes"
}

# $1 is a note id or "all".
cancel_notes() {
  local LC_ALL=C
  local which="$1" file count=0
  local re='^[0-9]{13}-[0-9a-f]{8}$'
  if [ "$which" = "all" ]; then
    for file in "${NOTES_DIR}"/*.json; do
      read_note "$file" >/dev/null || continue
      rm -f "$file" 2>/dev/null || fail 1 "note: could not remove ${file}"
      count=$((count + 1))
    done
  else
    [[ "$which" =~ $re ]] || fail 2 "note: '${which}' is not a note id"
    file="${NOTES_DIR}/${which}.json"
    read_note "$file" >/dev/null || fail 2 "note: ${BOT} has no note ${which}"
    rm -f "$file" 2>/dev/null || fail 1 "note: could not remove ${file}"
    count=1
  fi
  printf 'Cancelled %s note(s) for %s.\n' "$count" "$BOT"
}

# How far away $1 milliseconds is, in whole units, never less than a minute.
time_span() {
  local minutes=$(($1 / 60000))
  if [ "$minutes" -lt 60 ]; then
    printf '%d min' "$((minutes > 0 ? minutes : 1))"
  elif [ "$minutes" -lt 1440 ]; then
    printf '%d h %d min' "$((minutes / 60))" "$((minutes % 60))"
  else
    printf '%d d %d h' "$((minutes / 1440))" "$((minutes % 1440 / 60))"
  fi
}

# The epoch milliseconds at which a note created at $2 with <when> $1 is due.
due_time() {
  local LC_ALL=C
  local when="$1" created="$2" ahead
  local relative='^\+([1-9][0-9]{0,4})([mhd])$'
  local clock='^([01]?[0-9]|2[0-3]):[0-5][0-9]$'
  if [ "$when" = "now" ]; then
    printf '%s' "$created"
  elif [[ "$when" =~ $relative ]]; then
    case "${BASH_REMATCH[2]}" in
      m) ahead=$((BASH_REMATCH[1] * 60000)) ;;
      h) ahead=$((BASH_REMATCH[1] * 3600000)) ;;
      d) ahead=$((BASH_REMATCH[1] * 86400000)) ;;
    esac
    [ "$ahead" -le "$MAX_AHEAD_MS" ] || return 1
    printf '%s' "$((created + ahead))"
  elif [[ "$when" =~ $clock ]]; then
    # The first minute that reads so on this computer's clock, of those that began
    # less than 120 seconds ago or are still to come. One that has begun means now:
    # the time was asked for just before it passed. Asking minute by minute needs
    # no date arithmetic, which differs between systems, and holds across a change
    # to or from summer time.
    [ ${#when} -eq 5 ] || when="0${when}"
    jq -n --arg at "$when" --argjson created "$created" '
      (((($created - 120000) / 60000 | floor) + 1) * 60) as $from
      | first(range($from; $from + 259200; 60) | select(strflocaltime("%H:%M") == $at)) * 1000
      | if . < $created then $created else . end'
  else
    return 1
  fi
}

# The first time after $3 (epoch ms) that the clock reads $1 (HH:MM) on a day that
# $2 (day or weekday) takes. A time skipped by a change to summer time is left out
# that day, as in the daemon.
repeat_time() {
  jq -n --arg at "$1" --arg every "$2" --argjson created "$3" '
    ((($created / 60000 | floor) + 1) * 60) as $from
    | first(range($from; $from + 691200; 60)
        | select(strflocaltime("%H:%M") == $at and ($every == "day" or (strflocaltime("%u") | tonumber) <= 5))) * 1000'
}

# add_note <when> [--from-bot] [--origin <label>] [--every day|weekday] <text>...
add_note() {
  local when="$1" from="local" origin="" every="" repeats="" text created due length id random tmp count raw
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --from-bot)
        from="bot"
        shift
        ;;
      --origin)
        [ $# -ge 2 ] || fail 2 "$USAGE"
        origin="$2"
        shift 2
        ;;
      --every)
        [ $# -ge 2 ] && [ -z "$every" ] || fail 2 "$USAGE"
        case "$2" in
          day | weekday) every="$2" ;;
          *) fail 2 "$USAGE" ;;
        esac
        shift 2
        ;;
      *) break ;;
    esac
  done

  # The tests set the clock here (epoch milliseconds); nothing else does.
  if [[ "${SENTINEL_NOTE_TEST_NOW_MS:-}" =~ ^[1-9][0-9]{12}$ ]]; then
    created="$SENTINEL_NOTE_TEST_NOW_MS"
  else
    created="$(jq -n 'now * 1000 | floor')"
  fi
  due="$(due_time "$when" "$created")" ||
    fail 2 "note: bad time '${when}': use now, +<N>m, +<N>h, +<N>d (at most 30 days), H:MM or HH:MM"

  if [ -n "$every" ]; then
    case "$when" in
      *:*) ;;
      *) fail 2 "note: --every takes a time of day (H:MM or HH:MM), not '${when}'" ;;
    esac
    [ ${#when} -eq 5 ] || when="0${when}"
    due="$(repeat_time "$when" "$every" "$created")" && [ -n "$due" ] ||
      fail 1 "note: could not work out the first time"
    repeats="${every} ${when}"
  fi

  [ $# -gt 0 ] || fail 2 "note: the text is empty"
  # Kept as a JSON string throughout, so that the shell never changes it. Read
  # with --rawfile: jq 1.7's -R breaks a character that falls across two reads.
  # From a file: a native Windows jq cannot open /dev/stdin.
  raw="$(mktemp "${TMPDIR:-/tmp}/sentinel-note.XXXXXX")" || fail 1 "note: could not read the text"
  if [ $# -eq 1 ] && [ "$1" = "-" ]; then
    LC_ALL=C tr -d '\000' >"$raw"
  else
    local IFS=' '
    printf '%s' "$*" >"$raw"
  fi
  text="$(jq -n --rawfile raw "$raw" "$(note_jq_defs) \$raw | clean")" || text=""
  rm -f "$raw"
  [ -n "$text" ] || fail 1 "note: could not read the text"
  length="$(jq 'length' <<<"$text")"
  [ "$length" -gt 0 ] || fail 2 "note: the text is empty"
  [ "$length" -le "$MAX_TEXT" ] || fail 2 "note: the text has ${length} characters, at most ${MAX_TEXT} fit in a note"

  # Anything that is not a label is left out, not refused.
  local label_re='^[A-Za-z0-9._ -]{0,40}$'
  local LC_ALL=C
  [[ "$origin" =~ $label_re ]] || origin=""

  count="$(pending_notes | wc -l)"
  [ "$((count))" -lt "$MAX_PENDING" ] ||
    fail 3 "${BOT} already has ${MAX_PENDING} notes pending. Cancel one with: note ${BOT} --cancel <id>"

  random="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  id="$(printf '%013d-%s' "$created" "$random")"
  tmp="${NOTES_DIR}/.tmp-${id}"
  # Written under another name and moved into place: the daemon never sees half a
  # note.
  if ! (
    umask 077
    mkdir -p "$NOTES_DIR" && chmod 700 "$NOTES_DIR" &&
      jq -cn --arg id "$id" --argjson due "$due" --argjson created "$created" \
        --arg from "$from" --arg origin "$origin" --argjson text "$text" --arg every "$repeats" \
        '{id: $id, due: $due, created: $created, from: $from, origin: $origin, text: $text}
          + (if $every == "" then {} else {every: $every} end)' >"$tmp" &&
      mv "$tmp" "${NOTES_DIR}/${id}.json"
  ) 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || true
    fail 1 "note: could not write the note in ${NOTES_DIR}"
  fi

  if [ "$due" -le "$created" ]; then
    printf 'Note %s for %s is due now.\n' "$id" "$BOT"
  else
    printf 'Note %s for %s is due %s (local time), in %s%s.\n' "$id" "$BOT" \
      "$(jq -nr --argjson due "$due" '$due / 1000 | floor | strflocaltime("%Y-%m-%d %H:%M")')" \
      "$(time_span "$((due - created))")" "${every:+, then every ${every}}"
  fi
}

[ $# -ge 2 ] || fail 2 "$USAGE"
command -v jq >/dev/null 2>&1 || fail 1 "note: jq is not installed"

BOT="$1"
shift

# jq's own errors are discarded: they can quote the file, which holds tokens.
jq -es 'length == 1 and (.[0] | type == "object")' "$BOTS_FILE" >/dev/null 2>&1 ||
  fail 1 "note: ${BOTS_FILE} is missing, cannot be read or is not a JSON object"

# Only a valid bot name may become part of a path.
if ! valid_bot_name "$BOT" || ! jq -e --arg b "$BOT" 'has($b)' "$BOTS_FILE" >/dev/null 2>&1; then
  names="$(jq -r "[keys_unsorted[] | select(. != \"_config\") | select(${JQ_VALID_NAME})] | join(\", \")" "$BOTS_FILE" 2>/dev/null)"
  fail 2 "note: unknown bot '${BOT}'. Bots: ${names:-(none)}"
fi
NOTES_DIR="${SENTINEL_DIR}/run/${BOT}/notes"

case "$1" in
  --list)
    [ $# -eq 1 ] || fail 2 "$USAGE"
    list_notes
    ;;
  --cancel)
    [ $# -eq 2 ] || fail 2 "$USAGE"
    cancel_notes "$2"
    ;;
  *) add_note "$@" ;;
esac
