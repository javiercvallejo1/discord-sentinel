#!/bin/bash
#
# uninstall-daemon.sh — Remove the sentinel daemon (macOS launchd or Linux systemd).
#
# Stops the service, ends the bot sessions and removes the deployed files.
# bots.json, personalities/ and run/ are kept.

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
OS="$(uname -s)"

# `screen -S <name>` matches by prefix, so quitting "claude-agent-1" can hit
# "claude-agent-10". Quit only the sessions whose name matches exactly.
quit_screen() {
  { screen -ls 2>/dev/null || true; } \
    | awk -v want=".$1" 'index($1, ".") && substr($1, index($1, ".")) == want { print $1 }' \
    | while read -r id; do screen -S "$id" -X quit 2>/dev/null || true; done
}

# Print $1 as an absolute path with symlinks, "." and ".." resolved. Parts that
# do not exist yet are kept as written.
resolve_path() {
  local path="$1" out="" part
  local -a parts
  # Git Bash on Windows: C:\x or C:/x is absolute too.
  case "$path" in
    [A-Za-z]:[\\/]*) path="$(cygpath -u "$path")" ;;
  esac
  case "$path" in
    /*) ;;
    *) path="${PWD}/${path}" ;;
  esac
  IFS=/ read -r -a parts <<<"$path"
  for part in "${parts[@]}"; do
    case "$part" in
      "" | .) ;;
      ..) out="${out%/*}" ;;
      *)
        out="${out}/${part}"
        if [ -d "$out" ]; then
          out="$(cd -P "$out" && pwd -P)"
          out="${out%/}"
        fi
        ;;
    esac
  done
  printf '%s\n' "${out:-/}"
}

# The launchd and systemd units always run the default directory, so only that
# one owns the service. A second instance must not touch it or report on it.
service_is_ours() {
  [ "$(resolve_path "$1")" = "$(resolve_path "${HOME}/.claude/discord-sentinel")" ]
}

echo "Uninstalling Discord Sentinel daemon..."

# SENTINEL_SKIP_SERVICE=1, or a directory other than the default, leaves
# launchd/systemd alone: only the sessions that belong to SENTINEL_DIR are ended.
if [ "${SENTINEL_SKIP_SERVICE:-}" = "1" ]; then
  echo "SENTINEL_SKIP_SERVICE=1 — leaving the service alone."
elif ! service_is_ours "$SENTINEL_DIR"; then
  echo "${SENTINEL_DIR} is not the directory the service manages — leaving the service alone."
else
case "${OS}" in
  Darwin)
    PLIST_NAME="com.claude.discord-sentinel"
    PLIST_FILE="${HOME}/Library/LaunchAgents/${PLIST_NAME}.plist"

    # Stop the service
    if launchctl list "${PLIST_NAME}" &>/dev/null; then
      echo "Stopping sentinel service..."
      launchctl unload "${PLIST_FILE}" 2>/dev/null || true
    fi

    rm -f "${PLIST_FILE}"
    echo "Removed launchd service."
    ;;

  Linux)
    SERVICE_NAME="claude-discord-sentinel"
    SERVICE_FILE="${HOME}/.config/systemd/user/${SERVICE_NAME}.service"

    if command -v systemctl &>/dev/null; then
      echo "Stopping sentinel service..."
      systemctl --user stop "${SERVICE_NAME}" 2>/dev/null || true
      systemctl --user disable "${SERVICE_NAME}" 2>/dev/null || true
      systemctl --user daemon-reload 2>/dev/null || true
    fi

    rm -f "${SERVICE_FILE}"
    echo "Removed systemd user service."
    ;;

  MINGW* | MSYS* | CYGWIN*)
    if [ -f "${SENTINEL_DIR}/winhost.ts" ] && command -v bun &>/dev/null; then
      echo "Stopping sentinel service..."
      bun "${SENTINEL_DIR}/winhost.ts" service-stop 2>/dev/null || true
    fi
    rm -f "$(cygpath -u "${APPDATA}")/Microsoft/Windows/Start Menu/Programs/Startup/discord-sentinel.cmd"
    echo "Removed the Startup folder entry."
    ;;

  *)
    echo "Warning: unsupported OS '${OS}'. Skipping service removal."
    ;;
esac
fi

# Kill any running screen sessions
for lock in "${SENTINEL_DIR}"/locks/*.lock; do
  [ -f "$lock" ] || continue
  pid=$(cat "$lock" 2>/dev/null)
  kill "$pid" 2>/dev/null || true
  botname=$(basename "$lock" .lock)
  quit_screen "claude-${botname}"
done

# The screen stand-in install-daemon.sh wrote on Windows; never a real screen.
if grep -qs '^# discord-sentinel: screen for Windows' "${HOME}/.local/bin/screen"; then
  rm -f "${HOME}/.local/bin/screen"
fi

# Remove the deployed files, as listed by the manifest installed with them (or,
# for an install that predates it, the one in the plugin this script came from).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST="${SENTINEL_DIR}/runtime-files.txt"
if [ ! -f "$MANIFEST" ]; then
  MANIFEST="${SCRIPT_DIR}/../sentinel/runtime-files.txt"
fi

if [ -f "$MANIFEST" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    # Same comment rule as the installer: "#" starts one anywhere on a line.
    IFS=$'\t' read -r _ dst _ <<<"${line%%#*}"
    # Only plain file names, and never the owner's data.
    case "$dst" in
      "" | */* | . | .. | bots.json) continue ;;
    esac
    if [ -f "${SENTINEL_DIR}/${dst}" ]; then
      rm -f "${SENTINEL_DIR}/${dst}"
    fi
  done <"$MANIFEST"
  echo "Removed deployed files."
else
  echo "Warning: no runtime-files.txt found; deployed files were left in ${SENTINEL_DIR}/." >&2
fi

echo ""
echo "Sentinel uninstalled."
echo "Bot data preserved at: ${SENTINEL_DIR}/"
echo "  To fully remove: rm -rf ${SENTINEL_DIR}/"
echo "  Channel configs: ~/.claude/channels/discord-*/"
