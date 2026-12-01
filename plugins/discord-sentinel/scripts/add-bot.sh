#!/bin/bash
#
# add-bot — Register a new Discord bot in the sentinel pool.
#
# Usage:
#   add-bot <name> --token-file <path> [project-dir] [model]
#   add-bot <name> - [project-dir] [model]          token on stdin
#   add-bot <name> <token> [project-dir] [model]    token visible in `ps`
#
# --token-file reads the first line of the file and deletes the file.
#
# Adds the bot to bots.json (sentinel hot-reloads via file watcher).
# Channel config is auto-provisioned by the sentinel.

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

usage() {
  echo "Usage: add-bot <name> --token-file <path> [project-dir] [model]"
  echo "       add-bot <name> - [project-dir] [model]"
  echo "       add-bot <name> <token> [project-dir] [model]"
  echo ""
  echo "  name        Bot identifier (e.g., agent-3). Used for screen sessions and locks."
  echo "  token       Discord bot token from Developer Portal. Prefer --token-file"
  echo "              (the file is deleted once read) or - (read from stdin)."
  echo "  project-dir Optional project directory. Falls back to _config.default_project."
  echo "  model       Optional Claude model (e.g. sonnet, opus, claude-fable-5)."
  echo "              Omit to inherit from ~/.claude/settings.json."
  echo ""
  echo "Current bots:"
  jq -r 'to_entries[] | select(.key != "_config") | "  \(.key) — \(.value.label)"' "$BOTS_FILE" 2>/dev/null || echo "  (none)"
  exit 1
}

[ $# -ge 2 ] || usage

NAME="$1"
shift
TOKEN=""
TOKEN_FILE=""
case "$1" in
  --token-file)
    [ $# -ge 2 ] || usage
    TOKEN_SOURCE="file"
    TOKEN_FILE="$2"
    shift 2
    ;;
  -)
    TOKEN_SOURCE="stdin"
    shift
    ;;
  --*) usage ;;
  *)
    TOKEN_SOURCE="argument"
    TOKEN="$1"
    shift
    echo "Note: the token was visible in the process list while this command ran; next time use --token-file <path>." >&2
    ;;
esac
PROJECT="${1:-}"
MODEL="${2:-}"
LABEL="${NAME}"

# The daemon, the hooks and doctor use the same rule. It also keeps "_config"
# and anything with a path or shell metacharacter out.
valid_bot_name() {
  local LC_ALL=C
  local re='^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
  [[ "$1" =~ $re ]]
}

if ! valid_bot_name "$NAME"; then
  echo "Error: bot name must start with a letter or digit, contain only letters, digits, hyphens or underscores, and be at most 64 characters" >&2
  exit 1
fi

# jq's own errors are discarded: they can quote the file, which holds tokens.
if ! jq -es 'length == 1 and (.[0] | type == "object")' "$BOTS_FILE" >/dev/null 2>&1; then
  echo "Error: ${BOTS_FILE} is missing or is not a valid JSON object. Run /install, or doctor to see why." >&2
  exit 1
fi

# Check if bot already exists
if jq -e --arg name "$NAME" 'has($name)' "$BOTS_FILE" >/dev/null 2>&1; then
  echo "Bot '$NAME' already exists. Remove it first or choose a different name."
  exit 1
fi

# Create project directory if specified and missing
if [ -n "$PROJECT" ] && [ ! -d "$PROJECT" ]; then
  echo "Project directory $PROJECT does not exist — creating it."
  mkdir -p "$PROJECT" || { echo "Error: could not create $PROJECT" >&2; exit 1; }
fi

# Read the token last, so a refused command leaves the token file in place.
case "$TOKEN_SOURCE" in
  file)
    if [ ! -f "$TOKEN_FILE" ] || [ ! -r "$TOKEN_FILE" ]; then
      echo "Error: cannot read the token file ${TOKEN_FILE}" >&2
      exit 1
    fi
    # read fails on a last line without a newline but still fills the variable.
    IFS= read -r TOKEN <"$TOKEN_FILE" || true
    rm -f "$TOKEN_FILE" || { echo "Error: could not delete ${TOKEN_FILE}" >&2; exit 1; }
    ;;
  stdin)
    IFS= read -r TOKEN || true
    ;;
esac
TOKEN="${TOKEN#"${TOKEN%%[![:space:]]*}"}"
TOKEN="${TOKEN%"${TOKEN##*[![:space:]]}"}"
if [ -z "$TOKEN" ]; then
  echo "Error: the token is empty" >&2
  exit 1
fi

# Add to bots.json (sentinel watches this file and hot-reloads)
# The file holds bot tokens: the umask keeps the rewritten copy private. jq gets
# the token through its environment, so it never appears in the process list.
if ! (
  umask 077
  SENTINEL_NEW_TOKEN="$TOKEN" jq \
    --arg name "$NAME" \
    --arg label "$LABEL" \
    --arg project "$PROJECT" \
    --arg model "$MODEL" \
    '.[$name] = ({token: env.SENTINEL_NEW_TOKEN, label: $label}
      + (if $project != "" then {project: $project} else {} end)
      + (if $model   != "" then {model: $model}     else {} end))' \
    "$BOTS_FILE" >"${BOTS_FILE}.tmp"
) || ! mv "${BOTS_FILE}.tmp" "$BOTS_FILE"; then
  rm -f "${BOTS_FILE}.tmp"
  echo "Error: could not write ${BOTS_FILE}" >&2
  exit 1
fi

echo "Added bot '$NAME' to pool."
echo "Sentinel will auto-provision channel config and connect within seconds."
