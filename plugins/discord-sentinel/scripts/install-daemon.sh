#!/bin/bash
#
# install-daemon.sh — Install the sentinel daemon (macOS launchd or Linux systemd).
#
# Usage: install-daemon.sh <plugin-root>
#
# Copies sentinel files to ~/.claude/discord-sentinel/, installs dependencies,
# and sets up the appropriate service manager (launchd on macOS, systemd on Linux,
# a Startup folder entry on Windows under Git Bash).

set -euo pipefail

PLUGIN_ROOT="${1:-.}"
DEFAULT_SENTINEL_DIR="${HOME}/.claude/discord-sentinel"
SENTINEL_DIR="${SENTINEL_DIR:-${DEFAULT_SENTINEL_DIR}}"
OS="$(uname -s)"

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

# The service units do not pass SENTINEL_DIR, so a service registered for another
# directory would run its sentinel.ts against the default one and replace the
# live daemon.
check_install_dir() {
  [ "${SENTINEL_SKIP_SERVICE:-}" != "1" ] || return 0
  if [ "$(resolve_path "$1")" != "$(resolve_path "$2")" ]; then
    echo "Error: SENTINEL_DIR=$1 is not the default $2, and the service always manages the default directory." >&2
    echo "Unset SENTINEL_DIR, or set SENTINEL_SKIP_SERVICE=1 to install files only." >&2
    return 1
  fi
}

check_install_dir "$SENTINEL_DIR" "$DEFAULT_SENTINEL_DIR" || exit 1
if [ "${SENTINEL_SKIP_SERVICE:-}" != "1" ]; then
  # However it was spelled, the service gets the plain default path.
  SENTINEL_DIR="$DEFAULT_SENTINEL_DIR"
else
  SENTINEL_DIR="$(resolve_path "$SENTINEL_DIR")"
fi

echo "Installing Discord Sentinel daemon..."
echo "Detected OS: ${OS}"

# ── Check prerequisites ─────────────────────────────────────────────────────
if ! command -v bun &>/dev/null; then
  echo "Error: bun is required. Install it: curl -fsSL https://bun.sh/install | bash"
  exit 1
fi

if ! command -v jq &>/dev/null; then
  echo "Error: jq is required. Install it via your package manager (brew install jq / apt install jq / dnf install jq)"
  exit 1
fi

# Windows has no screen: winhost.ts stands in for it, and needs a bun that can
# run a pseudo console.
case "${OS}" in
  MINGW* | MSYS* | CYGWIN*)
    if ! bun -e 'Bun.spawn(["cmd.exe","/c","exit"],{terminal:{cols:20,rows:5}})' &>/dev/null; then
      echo "Error: this bun cannot run a terminal on Windows. Upgrade it: winget upgrade Oven-sh.Bun (1.5 or later)"
      exit 1
    fi
    ;;
  *)
if ! command -v screen &>/dev/null; then
  echo "Error: screen is required. Install it via your package manager (brew install screen / apt install screen / dnf install screen)"
  exit 1
fi
    ;;
esac

if [ "${SENTINEL_SKIP_SERVICE:-}" != "1" ] && ! command -v claude &>/dev/null; then
  echo "Error: claude CLI is required. Install Claude Code from https://claude.ai/code"
  exit 1
fi

BUN_PATH=$(which bun)

# ── Check the runtime manifest ──────────────────────────────────────────────
# sentinel/runtime-files.txt lists every deployed file, one per line:
# source<TAB>deployed name<TAB>octal mode. "#" starts a comment.
MANIFEST="${PLUGIN_ROOT}/sentinel/runtime-files.txt"
if [ ! -f "$MANIFEST" ]; then
  echo "Error: ${MANIFEST} not found. Pass the plugin root: install-daemon.sh <plugin-root>" >&2
  exit 1
fi

manifest_entries() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    [[ "$line" =~ ^[[:space:]]*$ ]] || printf '%s\n' "$line"
  done <"$MANIFEST"
}

bad_entry() {
  echo "Error: bad line in ${MANIFEST}: $1" >&2
  exit 1
}

# All lines are checked before anything is written.
while IFS=$'\t' read -r src dst mode extra; do
  entry="${src} ${dst} ${mode}"
  if [ -z "$dst" ] || [ -n "$extra" ]; then
    bad_entry "$entry"
  fi
  [[ "$mode" =~ ^[0-7]{3}$ ]] || bad_entry "$entry"
  case "/${src}/" in
    //* | */../*) bad_entry "$entry" ;;
  esac
  # A deployed name is a plain file name that cannot clobber the owner's data.
  case "$dst" in
    */* | . | .. | bots.json | locks | logs | personalities | run) bad_entry "$entry" ;;
  esac
  if [ ! -f "${PLUGIN_ROOT}/${src}" ]; then
    echo "Error: ${src} is listed in runtime-files.txt but missing from ${PLUGIN_ROOT}." >&2
    exit 1
  fi
done < <(manifest_entries)

# ── Create sentinel directory ───────────────────────────────────────────────
mkdir -p "${SENTINEL_DIR}"/{locks,logs,personalities,run}
# bots.json and the spawn wrappers hold bot tokens: keep every directory private.
chmod 700 "${SENTINEL_DIR}" "${SENTINEL_DIR}"/{locks,logs,personalities,run}
for log_file in "${SENTINEL_DIR}"/logs/*.log; do
  if [ -f "$log_file" ]; then
    chmod 600 "$log_file"
  fi
done

# ── Copy sentinel files ─────────────────────────────────────────────────────
while IFS=$'\t' read -r src dst mode; do
  cp "${PLUGIN_ROOT}/${src}" "${SENTINEL_DIR}/${dst}"
  chmod "$mode" "${SENTINEL_DIR}/${dst}"
done < <(manifest_entries)

# Files that earlier versions deployed and nothing uses any more.
rm -f "${SENTINEL_DIR}/sentinel-lock.sh" "${SENTINEL_DIR}/session-start-hook.sh"

# ── Initialize bots.json if it doesn't exist ────────────────────────────────
if [ ! -f "${SENTINEL_DIR}/bots.json" ]; then
  (umask 077 && cat > "${SENTINEL_DIR}/bots.json") <<'BOTS'
{
  "_config": {
    "owner_id": "",
    "default_project": ""
  }
}
BOTS
  echo "Created empty bots.json — set owner_id before you DM a bot: without it every DM is ignored."
fi
chmod 600 "${SENTINEL_DIR}/bots.json"

# ── Install dependencies ────────────────────────────────────────────────────
if [ "${SENTINEL_SKIP_DEPS:-}" = "1" ]; then
  echo "SENTINEL_SKIP_DEPS=1 — not installing dependencies."
else
  echo "Installing dependencies..."
  (cd "${SENTINEL_DIR}" && bun install --silent --frozen-lockfile)
fi

# SENTINEL_SKIP_SERVICE=1 stops here: files only. Nothing below runs, so the
# script never calls `claude`, launchctl or systemctl. Used by the tests and for
# a second, manually started instance (set SENTINEL_DIR as well).
if [ "${SENTINEL_SKIP_SERVICE:-}" = "1" ]; then
  echo ""
  echo "SENTINEL_SKIP_SERVICE=1 — files installed to ${SENTINEL_DIR}; no service registered."
  exit 0
fi

# ── Install discord channel plugin ──────────────────────────────────────────
# The sentinel spawns claude with --channels plugin:discord@claude-plugins-official.
# Without this plugin installed claude cannot send or receive Discord messages.
if claude plugins list 2>/dev/null | grep -q 'discord@claude-plugins-official'; then
  echo "Discord channel plugin already installed."
else
  echo "Installing discord channel plugin..."
  claude plugins install discord@claude-plugins-official || \
    echo "WARNING: failed to install discord channel plugin — bots will be unable to reply on Discord. Run 'claude plugins install discord@claude-plugins-official' manually."
fi

# ── Install service (OS-specific) ───────────────────────────────────────────
case "${OS}" in
  Darwin)
    # macOS — launchd
    PLIST_DIR="${HOME}/Library/LaunchAgents"
    PLIST_NAME="com.claude.discord-sentinel"
    PLIST_FILE="${PLIST_DIR}/${PLIST_NAME}.plist"

    # Unload existing service if present
    if launchctl list "${PLIST_NAME}" &>/dev/null; then
      echo "Stopping existing sentinel service..."
      launchctl unload "${PLIST_FILE}" 2>/dev/null || true
    fi

    mkdir -p "${PLIST_DIR}"
    cat > "${PLIST_FILE}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${PLIST_NAME}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${BUN_PATH}</string>
        <string>${SENTINEL_DIR}/sentinel.ts</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${SENTINEL_DIR}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${SENTINEL_DIR}/logs/sentinel-stdout.log</string>
    <key>StandardErrorPath</key>
    <string>${SENTINEL_DIR}/logs/sentinel-stderr.log</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
</dict>
</plist>
PLIST
    launchctl load "${PLIST_FILE}"

    echo ""
    echo "Sentinel daemon installed and running (macOS/launchd)."
    echo "  Daemon: ${SENTINEL_DIR}/sentinel.ts"
    echo "  Service: ${PLIST_FILE}"
    echo "  Logs: ${SENTINEL_DIR}/logs/"
    ;;

  Linux)
    # Linux — systemd user service
    if ! command -v systemctl &>/dev/null; then
      echo "Error: systemctl not found. This plugin requires systemd on Linux."
      echo "Supported distros: Ubuntu, Debian, Fedora, Arch, etc. (anything with systemd)"
      exit 1
    fi

    SERVICE_DIR="${HOME}/.config/systemd/user"
    SERVICE_NAME="claude-discord-sentinel"
    SERVICE_FILE="${SERVICE_DIR}/${SERVICE_NAME}.service"

    mkdir -p "${SERVICE_DIR}"
    cat > "${SERVICE_FILE}" <<SERVICE
[Unit]
Description=Discord Sentinel - Bot pool manager for Claude Code
After=network.target

[Service]
Type=simple
# Bot sessions run in screen under this unit: a daemon exit must not end them.
KillMode=process
ExecStart=${BUN_PATH} ${SENTINEL_DIR}/sentinel.ts
WorkingDirectory=${SENTINEL_DIR}
Restart=always
RestartSec=5
Environment="PATH=/usr/local/bin:/usr/bin:/bin:%h/.bun/bin:%h/.local/bin"
StandardOutput=append:${SENTINEL_DIR}/logs/sentinel-stdout.log
StandardError=append:${SENTINEL_DIR}/logs/sentinel-stderr.log

[Install]
WantedBy=default.target
SERVICE

    # Load the new unit before stopping a running service: the stop then follows
    # its KillMode. Under an older unit it would end the bot sessions.
    systemctl --user daemon-reload

    # Stop existing service if present
    if systemctl --user is-active "${SERVICE_NAME}" &>/dev/null; then
      echo "Stopping existing sentinel service..."
      systemctl --user stop "${SERVICE_NAME}" 2>/dev/null || true
    fi

    # Enable and start
    systemctl --user enable "${SERVICE_NAME}.service"
    systemctl --user start "${SERVICE_NAME}.service"

    # Enable linger so the service survives logout
    if command -v loginctl &>/dev/null; then
      loginctl enable-linger "${USER}" 2>/dev/null || echo "Note: couldn't enable linger (needs sudo). The daemon may stop on logout."
    fi

    echo ""
    echo "Sentinel daemon installed and running (Linux/systemd)."
    echo "  Daemon: ${SENTINEL_DIR}/sentinel.ts"
    echo "  Service: ${SERVICE_FILE}"
    echo "  Status: systemctl --user status ${SERVICE_NAME}"
    echo "  Logs: journalctl --user -u ${SERVICE_NAME} -f"
    echo "         or: ${SENTINEL_DIR}/logs/"
    ;;

  MINGW* | MSYS* | CYGWIN*)
    # Windows — a supervisor (winhost.ts service) started from the Startup folder.
    # It restarts the daemon as systemd would, and leaves the sessions alone.
    win() { cygpath -w "$1"; }
    BUN_WIN="$(win "$BUN_PATH")"
    HOST_WIN="$(win "${SENTINEL_DIR}/winhost.ts")"
    STARTUP_DIR="$(cygpath -u "${APPDATA}")/Microsoft/Windows/Start Menu/Programs/Startup"
    STARTUP_FILE="${STARTUP_DIR}/discord-sentinel.cmd"

    # `screen` for the scripts (remove-bot, uninstall, doctor).
    mkdir -p "${HOME}/.local/bin"
    cat > "${HOME}/.local/bin/screen" <<SHIM
#!/bin/bash
# discord-sentinel: screen for Windows (winhost.ts)
exec "${BUN_PATH}" "\${SENTINEL_DIR:-${SENTINEL_DIR}}/winhost.ts" screen "\$@"
SHIM
    chmod 755 "${HOME}/.local/bin/screen"

    if "$BUN_PATH" "${SENTINEL_DIR}/winhost.ts" service-status &>/dev/null; then
      echo "Stopping existing sentinel service..."
      "$BUN_PATH" "${SENTINEL_DIR}/winhost.ts" service-stop || true
    fi

    mkdir -p "${STARTUP_DIR}"
    printf '@echo off\r\nstart "" conhost.exe --headless "%s" "%s" service\r\n' "$BUN_WIN" "$HOST_WIN" > "${STARTUP_FILE}"
    # Not inheriting this script's output: the service would hold it open, and
    # whatever reads it (Claude Code's shell) would wait for it forever.
    cmd.exe //c "$(win "${STARTUP_FILE}")" </dev/null >/dev/null 2>&1
    sleep 3

    echo ""
    if "$BUN_PATH" "${SENTINEL_DIR}/winhost.ts" service-status; then
      echo "Sentinel daemon installed and running (Windows)."
    else
      echo "WARNING: the service did not start. Look at ${SENTINEL_DIR}/logs/ and run: ${STARTUP_FILE}"
    fi
    echo "  Daemon: ${SENTINEL_DIR}/sentinel.ts"
    echo "  Service: ${STARTUP_FILE} (starts at logon)"
    echo "  Status: bun ${SENTINEL_DIR}/winhost.ts service-status"
    echo "  Logs: ${SENTINEL_DIR}/logs/"
    ;;

  *)
    echo "Error: unsupported OS '${OS}'. This plugin supports macOS, Linux and Windows (Git Bash)."
    exit 1
    ;;
esac

echo ""
echo "Next: add a bot with /add-bot"
