#!/bin/bash
#
# remove-bot — Remove a Discord bot from the sentinel pool.
#
# Usage:
#   remove-bot <name>
#
# Removes from bots.json. Sentinel hot-reloads and disconnects.
# Deletes the bot's lock and run/<name>/ state; keeps its personality file.
# Does NOT delete the channel config directory or Discord bot.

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

# `screen -S <name>` matches by prefix, so quitting "claude-agent-1" can hit
# "claude-agent-10". Quit only the sessions whose name matches exactly.
quit_screen() {
  { screen -ls 2>/dev/null || true; } \
    | awk -v want=".$1" 'index($1, ".") && substr($1, index($1, ".")) == want { print $1 }' \
    | while read -r id; do screen -S "$id" -X quit 2>/dev/null || true; done
}

if [ $# -lt 1 ]; then
  echo "Usage: remove-bot <name>"
  echo ""
  echo "Current bots:"
  jq -r 'to_entries[] | select(.key != "_config") | "  \(.key) — \(.value.label)"' "$BOTS_FILE" 2>/dev/null || echo "  (none)"
  exit 1
fi

NAME="$1"

# Only a valid bot name may become part of a path.
valid_bot_name() {
  local LC_ALL=C
  local re='^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
  [[ "$1" =~ $re ]]
}

# An older entry with an invalid name can still be removed from the file.
if [ "$NAME" = "_config" ] || ! jq -e --arg name "$NAME" 'has($name)' "$BOTS_FILE" >/dev/null 2>&1; then
  echo "Bot '$NAME' not found in pool."
  exit 1
fi

# Kill active session if any
LOCK="${SENTINEL_DIR}/locks/${NAME}.lock"
if valid_bot_name "$NAME" && [ -f "$LOCK" ]; then
  PID=$(cat "$LOCK")
  kill "$PID" 2>/dev/null || true
  rm -f "$LOCK"
  quit_screen "claude-${NAME}"
  echo "Killed active session for '$NAME'."
fi

( umask 077; jq --arg name "$NAME" 'del(.[$name])' "$BOTS_FILE" > "${BOTS_FILE}.tmp" ) \
  && mv "${BOTS_FILE}.tmp" "$BOTS_FILE"

# The saved conversation and other session state go with the bot.
if valid_bot_name "$NAME"; then
  rm -rf "${SENTINEL_DIR:?}/run/${NAME}"
fi

echo "Removed '$NAME' from pool. Sentinel will disconnect within seconds."
echo "Channel config at ~/.claude/channels/discord-${NAME}/ was kept (delete manually if needed)."
