#!/bin/bash
#
# doctor — Say why a bot is silent.
#
# Usage:
#   doctor [--online]   run the checks: one "PASS|WARN|FAIL <id> — <message>"
#                       line each, exit 1 if any FAIL
#                       --online also validates each bot token against Discord
#   doctor --status     print the state of the install as one JSON object
#
# Environment:
#   SENTINEL_DIR             install to inspect (default: this script's directory
#                            if it is deployed there, else ~/.claude/discord-sentinel)
#   SENTINEL_SKIP_SERVICE=1  never query launchd/systemd, never run claude
#
# No flag makes this script print a bot token. bots.json is only read through jq,
# jq's own error messages (which can quote the file) are discarded, and every
# line printed is redacted.

# Tracing would print the tokens.
set +x
set -o pipefail

CHECK_STATUS=false
ONLINE=false
for arg in "$@"; do
  case "$arg" in
    --status) CHECK_STATUS=true ;;
    --online) ONLINE=true ;;
    *)
      echo "Usage: doctor [--online] | doctor --status" >&2
      exit 2
      ;;
  esac
done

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
STATUS_FILE="${SENTINEL_DIR}/status.json"
LOGS_DIR="${SENTINEL_DIR}/logs"
INSTALLED_PLUGINS_FILE="${HOME}/.claude/plugins/installed_plugins.json"

PLUGIN_ID="discord-sentinel@discord-sentinel"
LAUNCHD_LABEL="com.claude.discord-sentinel"
SYSTEMD_UNIT="claude-discord-sentinel"
RELAY_MIN_VERSION="2.1.234"
TOKEN_RE='[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}'
# jq filter: true for a string that is a valid bot name.
JQ_VALID_NAME='((test("[^A-Za-z0-9_-]") | not) and test("^[A-Za-z0-9]") and length <= 64)'

have() {
  command -v "$1" >/dev/null 2>&1
}

skip_service() {
  [ "${SENTINEL_SKIP_SERVICE:-}" = "1" ]
}

# True if file $1 holds exactly one JSON object.
is_json_object() {
  [ -f "$1" ] && jq -es 'length == 1 and (.[0] | type == "object")' "$1" >/dev/null 2>&1
}

# The names in bots.json that are valid bot names, one per line.
valid_bot_names() {
  jq -r "keys_unsorted[] | select(. != \"_config\") | select(${JQ_VALID_NAME})" "$BOTS_FILE" 2>/dev/null
}

# Print the PID in a bot's lock file if that process is alive.
live_lock_pid() {
  local pid
  [ -f "${SENTINEL_DIR}/locks/$1.lock" ] || return 1
  pid="$(tr -d '[:space:]' 2>/dev/null <"${SENTINEL_DIR}/locks/$1.lock")" || return 1
  # 0 and 1 are never a session, and `kill -0 0` would succeed.
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$pid" != "1" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  printf '%s' "$pid"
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

# The name in run/<bot>/project (its first line, without surrounding blanks) when
# it is a valid project name, else "-". Whether it is still configured is for the
# caller: this does not read bots.json.
current_project_name() {
  local LC_ALL=C
  local file="${SENTINEL_DIR}/run/$1/project" line="" bytes
  local re='^[a-z0-9][a-z0-9_-]{0,31}$'
  if [ -f "$file" ] && [ -r "$file" ]; then
    bytes="$(wc -c <"$file" 2>/dev/null)" || bytes=0
    # A name is short: anything big is not one.
    if [ "$((bytes))" -le 4096 ]; then
      IFS= read -r line <"$file" 2>/dev/null || true
      line="${line#"${line%%[! $'\t']*}"}"
      line="${line%"${line##*[! $'\t']}"}"
    fi
  fi
  if [[ "$line" =~ $re ]]; then
    printf '%s' "$line"
  else
    printf -- '-'
  fi
}

# The folder the daemon starts a bot in.
bot_project() {
  local project
  project="$(jq -r --arg b "$1" \
    '[.[$b].project, ._config.default_project] | map(strings | select(length > 0)) | first // empty' \
    "$BOTS_FILE" 2>/dev/null)"
  printf '%s' "${project:-${HOME}/Documents}"
}

# The folder of the bot's current project: the configured folder of a named one,
# else the bot's own (project, _config.default_project, ~/Documents). $1 is the
# bot, $2 the current project name from run/<bot>/project ("-" for none). Prints
# "named" or "default", a tab, and the folder.
current_folder() {
  local folder=""
  if [ "$2" != "-" ] && [ "$2" != "default" ]; then
    folder="$(jq -r --arg b "$1" --arg n "$2" \
      '.[$b] | objects | .projects | objects | .[$n] | strings | select(startswith("/"))' "$BOTS_FILE" 2>/dev/null)"
  fi
  if [ -n "$folder" ]; then
    printf 'named\t%s' "$folder"
  else
    printf 'default\t%s' "$(bot_project "$1")"
  fi
}

# True when absolute paths $1 and $2 are the same directory: both exist, and are
# the same after links are resolved. A path that is missing or relative is a
# different one.
same_directory() {
  local a b
  case "$1" in /*) ;; *) return 1 ;; esac
  case "$2" in /*) ;; *) return 1 ;; esac
  a="$(cd "$1" 2>/dev/null && pwd -P)" || return 1
  b="$(cd "$2" 2>/dev/null && pwd -P)" || return 1
  [ -n "$a" ] && [ "$a" = "$b" ]
}

# Whether a pin made in folder $1 belongs to the launch folder $2 of a "named" or
# "default" project. A named project's folder must exist (it is never made); the
# default project's folder is made again at launch, so when it is missing the two
# paths are compared as text, without trailing slashes.
same_launch_folder() {
  local a b
  if same_directory "$1" "$2"; then
    return 0
  fi
  [ "$3" = "named" ] && return 1
  case "$1" in /*) ;; *) return 1 ;; esac
  [ -d "$1" ] && [ -d "$2" ] && return 1
  a="$(printf '%s' "$1" | sed 's:/*$::')"
  b="$(printf '%s' "$2" | sed 's:/*$::')"
  [ -n "$a" ] && [ "$a" = "$b" ]
}

# What the bot's next message does, from the files alone: pinned (a valid pin
# whose transcript exists, made in the folder of the current project), new-on-
# next-message (a pin file that will not be resumed: the reset marker, an
# unusable file, a transcript that is gone, a pin from another folder) or none (no
# pin file). $2 is the folder of the current project and $3 "named" or "default".
# A pin that records no folder is a 2.0 pin: the default project resumes it, a
# named project does not. The daemon also knows the age limit; its own value wins
# when it is running.
conversation_state() {
  local file="${SENTINEL_DIR}/run/$1/session.json" verdict="" pin_folder=""
  # A current project that is no longer configured is settled to default at the
  # next launch, which resumes default's parked pin: that is the file to judge.
  if [ "${4:-}" = "unconfigured" ]; then
    file="${SENTINEL_DIR}/run/$1/pins/default.json"
  fi
  if [ ! -e "$file" ]; then
    printf none
    return
  fi
  # Anything that exists and is not an ordinary file is a pin file that cannot be
  # resumed. It is never opened: a FIFO would block the reader.
  if [ ! -f "$file" ]; then
    printf new-on-next-message
    return
  fi
  verdict="$(jq -r '
    if type == "object"
      and (.session_id | type) == "string"
      and (.session_id | test("\\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\z"))
      and (.transcript_path | type) == "string" and .transcript_path != ""
      and (.reset != true)
    then "pin\t\(.transcript_path)"
    else "unusable" end' "$file" 2>/dev/null)"
  case "$verdict" in
    pin$'\t'*)
      if [ -e "${verdict#pin$'\t'}" ]; then
        pin_folder="$(jq -r '.cwd | strings' "$file" 2>/dev/null)"
        if [ -z "$pin_folder" ]; then
          [ "$3" = "named" ] || { printf pinned; return; }
        elif same_launch_folder "$pin_folder" "$2" "$3"; then
          printf pinned
          return
        fi
      fi
      ;;
  esac
  printf new-on-next-message
}

# running, stopped or unknown.
service_state() {
  local listing
  if skip_service || ! service_is_ours "$SENTINEL_DIR"; then
    echo unknown
    return
  fi
  case "$(uname -s)" in
    Darwin)
      listing="$(launchctl list "$LAUNCHD_LABEL" 2>/dev/null)"
      case "$listing" in
        *'"PID"'*) echo running ;;
        *) echo stopped ;;
      esac
      ;;
    Linux)
      if ! have systemctl; then
        echo unknown
      elif systemctl --user is-active --quiet "$SYSTEMD_UNIT" 2>/dev/null; then
        echo running
      else
        echo stopped
      fi
      ;;
    MINGW* | MSYS* | CYGWIN*)
      if ! have bun || [ ! -f "${SENTINEL_DIR}/winhost.ts" ]; then
        echo unknown
      elif bun "${SENTINEL_DIR}/winhost.ts" service-status >/dev/null 2>&1; then
        echo running
      else
        echo stopped
      fi
      ;;
    *) echo unknown ;;
  esac
}

# ── --status ────────────────────────────────────────────────────────────────
print_status() {
  local bots_in=/dev/null status_in=/dev/null installed_in=/dev/null rows="" name pid personality conversation current kind folder unconfigured

  if ! have jq; then
    echo "doctor: jq is required for --status" >&2
    exit 1
  fi

  if is_json_object "$BOTS_FILE"; then
    bots_in="$BOTS_FILE"
    while IFS= read -r name; do
      pid="$(live_lock_pid "$name")" || pid="-"
      personality=false
      [ -f "${SENTINEL_DIR}/personalities/${name}.md" ] && personality=true
      current="$(current_project_name "$name")"
      IFS=$'\t' read -r kind folder <<<"$(current_folder "$name" "$current")"
      unconfigured=""
      if [ "$kind" = "default" ] && [ "$current" != "-" ] && [ "$current" != "default" ]; then
        unconfigured="unconfigured"
      fi
      conversation="$(conversation_state "$name" "$folder" "$kind" "$unconfigured")"
      rows="${rows}${name} ${pid} ${personality} ${conversation} ${current}"$'\n'
    done < <(valid_bot_names)
  elif [ -e "$BOTS_FILE" ]; then
    echo "doctor: bots.json is not valid JSON or cannot be read; run doctor for details" >&2
  fi
  if is_json_object "$STATUS_FILE"; then
    status_in="$STATUS_FILE"
  fi
  if is_json_object "$INSTALLED_PLUGINS_FILE"; then
    installed_in="$INSTALLED_PLUGINS_FILE"
  fi

  # The output is built field by field: nothing else from bots.json can get in.
  if ! jq -n \
    --arg service "$(service_state)" \
    --arg rows "$rows" \
    --arg shape "$TOKEN_RE" \
    --slurpfile registry "$bots_in" \
    --slurpfile daemon_status "$status_in" \
    --slurpfile installed "$installed_in" '
    def object_or_empty: if type == "object" then . else {} end;
    ($registry[0]) as $reg
    | ($daemon_status[0]) as $st
    | (($reg // {}) | del(._config)) as $entries
    | [$entries[] | objects | .token | strings | select(length >= 8)] as $tokens
    | def redact: reduce $tokens[] as $t (gsub($shape; "[redacted]"); split($t) | join("[redacted]"));
      (try ($st.updated_at | sub("\\.[0-9]+"; "") | fromdateiso8601) catch null) as $updated
    | ($updated != null and (now - $updated) <= 120) as $fresh
    | ($rows | split("\n") | map(select(length > 0) | split(" ")
        | {(.[0]): {pid: ((.[1] | tonumber?) // null), personality: (.[2] == "true"), conversation: .[3], current: .[4]}})
        | add // {}) as $local
    | {
        source: (if $fresh then "daemon" else "fallback" end),
        service: $service,
        daemon: (if $fresh then $st | {version, pid, started_at, updated_at} else null end),
        installed_plugins: (($installed[0] | objects | .plugins | if type == "object" then keys else [] end) // []),
        config: (if $reg == null then null
                 else $reg._config | object_or_empty
                   | {owner_id: (.owner_id | if type == "string" then . else null end), default_project} end),
        bots: ($entries | with_entries(
          .key as $name
          | (.value | object_or_empty) as $e
          | ($local[$name] // {pid: null, personality: false, conversation: "none", current: "-"}) as $l
          | ($e.projects | if type == "object"
              then with_entries(select((.key | test("\\A[a-z0-9][a-z0-9_-]{0,31}\\z")) and .key != "default"
                and (.value | type == "string" and startswith("/"))))
                | if length == 0 then null else . end
              else null end) as $projects
          | (if $fresh then ($st.bots | object_or_empty | .[$name] | objects) // null else null end) as $d
          | .value = (
              ($e | {label, project, model, effort, permission_mode, approval_channel,
                     idle_timeout_minutes, timeout_hours, auto_recover_rate_limit,
                     plugins: (.plugins | if type == "array" and all(.[]; type == "string") then . else null end),
                     new_conversation_after_hours:
                       (.new_conversation_after_hours | if type == "number" and . > 0 and . < 1.7976931348623157e308 then . else null end)})
              + {projects: $projects,
                 current_project: ((($d // {}).current_project
                   | select(type == "string" and test("\\A[a-z0-9][a-z0-9_-]{0,31}\\z")))
                   // (if $l.current != "-" and $projects != null and ($projects | has($l.current)) then $l.current else "default" end))}
              + {personality: $l.personality,
                 conversation: ((($d // {}).conversation
                   | select(. == "pinned" or . == "new-on-next-message" or . == "none")) // $l.conversation)}
              + (if $d != null then
                   {status: $d.status,
                    session: ($d.session
                      | if type == "object" then {pid, started_at, session_id, ready} else null end)}
                 elif $l.pid != null then
                   {status: "active",
                    session: {pid: $l.pid, started_at: null, session_id: null, ready: null}}
                 else
                   {status: (if $service == "running" then "idle" else "offline" end), session: null}
                 end))
          | .key |= redact))
      }
    | (.. | strings) |= redact
  ' 2>/dev/null; then
    echo "doctor: could not build the status" >&2
    exit 1
  fi
}

if [ "$CHECK_STATUS" = "true" ]; then
  print_status
  exit 0
fi

# ── Checks ──────────────────────────────────────────────────────────────────
FAILED=false
TOKENS=()
if have jq && [ -f "$BOTS_FILE" ]; then
  while IFS= read -r token; do
    TOKENS+=("$token")
  done < <(jq -r 'del(._config) | .[] | objects | .token | strings | select(length >= 8)' "$BOTS_FILE" 2>/dev/null)
fi

# report <PASS|WARN|FAIL> <id> <message>
report() {
  local message="$3" token
  for token in "${TOKENS[@]}"; do
    [ -n "$token" ] && message=${message//"$token"/[redacted]}
  done
  message=${message//$'\n'/ }
  message="$(printf '%s' "$message" | LC_ALL=C sed -E "s/${TOKEN_RE}/[redacted]/g")"
  printf '%s %s — %s\n' "$1" "$2" "$message"
  if [ "$1" = "FAIL" ]; then
    FAILED=true
  fi
}

file_mode() {
  stat -L -c %a "$1" 2>/dev/null || stat -L -f %Lp "$1" 2>/dev/null
}

# Windows keeps a profile private with ACLs; there a Unix mode means nothing.
on_windows() {
  case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) return 0 ;; esac
  return 1
}

# The claude binary the daemon would launch.
claude_bin() {
  local candidate
  if [ -n "${SENTINEL_CLAUDE_BIN:-}" ]; then
    echo "$SENTINEL_CLAUDE_BIN"
    return
  fi
  for candidate in "${HOME}/.local/bin/claude" /usr/local/bin/claude /opt/homebrew/bin/claude; do
    if [ -e "$candidate" ]; then
      echo "$candidate"
      return
    fi
  done
  echo claude
}

# True if version $1 is lower than version $2 (both x.y.z).
version_older() {
  local IFS=. i
  local -a a b
  read -r -a a <<<"$1"
  read -r -a b <<<"$2"
  for i in 0 1 2; do
    if ((10#${a[i]:-0} < 10#${b[i]:-0})); then return 0; fi
    if ((10#${a[i]:-0} > 10#${b[i]:-0})); then return 1; fi
  done
  return 1
}

check_deps() {
  local tool missing=""
  for tool in bun jq screen curl; do
    have "$tool" || missing="${missing} ${tool}"
  done
  have "$(claude_bin)" || missing="${missing} claude"
  if [ -n "$missing" ]; then
    report FAIL deps "not found:${missing}"
  else
    report PASS deps "bun, jq, screen, curl and claude are installed"
  fi
}

# True on Linux when the installed unit predates KillMode=process: systemd then
# ends the bot sessions along with the daemon. Only the file is read.
unit_kills_sessions() {
  local unit="${HOME}/.config/systemd/user/${SYSTEMD_UNIT}.service"
  [ "$(uname -s)" = "Linux" ] && [ -f "$unit" ] &&
    ! grep -Eq '^[[:space:]]*KillMode[[:space:]]*=[[:space:]]*process[[:space:]]*$' "$unit"
}

check_service() {
  local state
  if skip_service; then
    report WARN service "skipped"
    return
  fi
  if ! service_is_ours "$SENTINEL_DIR"; then
    report WARN service "this directory is not the one the service manages"
    return
  fi
  state="$(service_state)"
  # A stopped service is the bigger problem, and one line is printed per check.
  if [ "$state" != "stopped" ] && unit_kills_sessions; then
    report WARN service "the service unit ends bot sessions whenever the daemon restarts; run /update to rewrite it"
    return
  fi
  case "$state" in
    running) report PASS service "the daemon service is running" ;;
    stopped) report FAIL service "the daemon service is not running; run /sentinel start, then /sentinel logs" ;;
    *) report WARN service "cannot tell whether the daemon service is running" ;;
  esac
}

check_version() {
  local registry="${HOME}/.claude/plugins/installed_plugins.json" deployed install_path installed
  if ! have jq; then
    report WARN version "not checked: jq is missing"
    return
  fi
  deployed="$(jq -r '.version | strings' "${SENTINEL_DIR}/package.json" 2>/dev/null)"
  if [ -z "$deployed" ]; then
    report WARN version "no deployed version in ${SENTINEL_DIR}/package.json; run /update"
    return
  fi
  install_path=""
  # Never opened unless it is an ordinary file: a FIFO would block the reader.
  if [ -f "$registry" ]; then
    install_path="$(jq -r --arg id "$PLUGIN_ID" \
      '.plugins[$id] | max_by(.lastUpdated) | .installPath | strings' "$registry" 2>/dev/null)"
  fi
  installed="$(jq -r '.version | strings' "${install_path}/.claude-plugin/plugin.json" 2>/dev/null)"
  if [ -z "$install_path" ] || [ -z "$installed" ]; then
    report WARN version "daemon v${deployed}; the installed plugin could not be found to compare"
  elif [ "$deployed" != "$installed" ]; then
    report WARN version "daemon v${deployed} differs from the installed plugin v${installed}; run /update"
  else
    report PASS version "daemon and plugin are v${deployed}"
  fi
}

# Sets REGISTRY_OK when the bots can be checked one by one.
check_registry() {
  local mode name detail count=0 fails="" warns=""
  REGISTRY_OK=false

  if [ ! -f "$BOTS_FILE" ]; then
    report FAIL registry "${BOTS_FILE} not found; run /install"
    return
  fi
  if ! have jq; then
    report WARN registry "not checked: jq is missing"
    return
  fi
  mode="$(file_mode "$BOTS_FILE")"
  if [ "$mode" != "600" ] && ! on_windows; then
    fails="bots.json is mode ${mode}, must be 0600 (chmod 600 ${BOTS_FILE})"
  fi
  if ! is_json_object "$BOTS_FILE"; then
    report FAIL registry "${fails:+${fails}; }bots.json is not a valid JSON object or cannot be read"
    return
  fi
  REGISTRY_OK=true

  # An unquoted id loses digits as a JSON number, and the daemon ignores it.
  # null counts as unset, as in the daemon; only another type is malformed.
  if jq -e '._config | type == "object" and (.owner_id | . != null and type != "string")' \
    "$BOTS_FILE" >/dev/null 2>&1; then
    fails="${fails:+${fails}; }_config.owner_id must be a quoted string"
  # Without a bot this is only an install that is not configured yet.
  elif ! jq -e '._config.owner_id | type == "string" and length > 0' "$BOTS_FILE" >/dev/null 2>&1; then
    if jq -e 'del(._config) | length > 0' "$BOTS_FILE" >/dev/null 2>&1; then
      fails="${fails:+${fails}; }_config.owner_id is not set, so every DM is ignored"
    else
      warns="_config.owner_id is not set; set it before adding a bot (/configure)"
    fi
  fi
  while IFS= read -r name; do
    fails="${fails:+${fails}; }invalid bot name ${name} (the daemon skips it)"
  done < <(jq -r "keys_unsorted[] | select(. != \"_config\") | select(${JQ_VALID_NAME} | not) | @json" "$BOTS_FILE" 2>/dev/null)

  for name in "${BOTS[@]}"; do
    count=$((count + 1))
    if ! jq -e --arg b "$name" '.[$b] | type == "object"' "$BOTS_FILE" >/dev/null 2>&1; then
      fails="${fails:+${fails}; }${name} is not an object"
      continue
    fi
    if ! jq -e --arg b "$name" '.[$b].token | type == "string" and length > 0' "$BOTS_FILE" >/dev/null 2>&1; then
      fails="${fails:+${fails}; }${name} has no token"
    fi
    # Prints the value only when the daemon would not recognise it.
    detail="$(jq -r --arg b "$name" '.[$b].permission_mode
      | select(. != null and (IN("bypass", "bypassPermissions", "auto", "acceptEdits", "manual", "dontAsk", "plan") | not))
      | @json' "$BOTS_FILE" 2>/dev/null)"
    if [ -n "$detail" ]; then
      warns="${warns:+${warns}; }${name} has unknown permission_mode ${detail} (treated as manual)"
    fi
  done

  if [ -n "$fails" ]; then
    report FAIL registry "${fails}${warns:+; ${warns}}"
  elif [ -n "$warns" ]; then
    report WARN registry "$warns"
  else
    report PASS registry "bots.json is valid, ${count} bot(s)"
  fi
}


# True if Claude Code trusts folder $1 or one of its ancestors.
is_trusted() {
  local dir="${1%/}" parent
  dir="${dir:-/}"
  while true; do
    if jq -e --arg d "$dir" '.projects[$d].hasTrustDialogAccepted == true' \
      "${HOME}/.claude.json" >/dev/null 2>&1; then
      return 0
    fi
    parent="$(dirname "$dir")"
    [ "$parent" != "$dir" ] || return 1
    dir="$parent"
  done
}

check_project() {
  local bot="$1" project="$2"
  if [ -d "$project" ]; then
    report PASS project "${bot}: ${project}"
  else
    report FAIL project "${bot}: folder ${project} does not exist; create it or change \"project\" in bots.json"
  fi
}

check_trust() {
  local bot="$1" project="$2" why="is not trusted by Claude Code"
  if ! is_json_object "${HOME}/.claude.json"; then
    why="may not be trusted (~/.claude.json cannot be read)"
  elif is_trusted "$project"; then
    report PASS trust "${bot}: ${project} is trusted"
    return
  fi
  report WARN trust "${bot}: ${project} ${why}; run \`claude\` in ${project} once and accept the prompt, or use a subfolder of a folder you already use with Claude Code"
}

check_personality() {
  local bot="$1"
  if [ -f "${SENTINEL_DIR}/personalities/${bot}.md" ]; then
    report PASS personality "${bot}: personality file present"
  else
    report WARN personality "${bot}: no personality file yet; the next session asks for one"
  fi
}

# True if the listing in SCREENS has a session named exactly $1 (`pid.name`).
has_screen() {
  printf '%s\n' "$SCREENS" |
    awk -v want=".$1" 'index($1, ".") && substr($1, index($1, ".")) == want { found = 1 } END { exit !found }'
}

# A session keeps the hooks it was started with, from the settings file of its
# launch. There is no prompt hook before 2.3.0.
check_prompt_hook() {
  local bot="$1"
  jq -e '.hooks.UserPromptSubmit | any(.[].hooks[]; .command | contains("bot-hook.sh"))' \
    "${SENTINEL_DIR}/run/${bot}/settings.json" >/dev/null 2>&1 && return
  report WARN hooks "${bot}: its running session is from before 2.3.0, so /model, /effort, /status, /help and notes do not reach it while it is awake; send /sleep and then a new message: the conversation is kept"
}

check_lock() {
  local bot="$1" pid screen_up=false
  # `screen -ls` exits non-zero in normal cases, so judge it by what it prints.
  case "$SCREENS" in
    *Socket*) ;;
    *)
      report WARN lock "${bot}: could not list screen sessions"
      return
      ;;
  esac
  has_screen "claude-${bot}" && screen_up=true
  pid="$(live_lock_pid "$bot")" || pid=""

  if [ -n "$pid" ] && [ "$screen_up" = "true" ]; then
    report PASS lock "${bot}: session running (PID ${pid})"
    check_prompt_hook "$bot"
  elif [ -n "$pid" ]; then
    report FAIL lock "${bot}: the lock holds live PID ${pid} but there is no screen claude-${bot}; if no session is running, delete locks/${bot}.lock"
  elif [ "$screen_up" = "true" ]; then
    report FAIL lock "${bot}: screen claude-${bot} exists without a live lock; look with screen -r claude-${bot}"
  elif [ -e "${SENTINEL_DIR}/locks/${bot}.lock" ]; then
    report WARN lock "${bot}: stale lock file locks/${bot}.lock and no session"
  else
    report PASS lock "${bot}: no session"
  fi
}

check_pin() {
  local bot="$1" file="${SENTINEL_DIR}/run/$1/session.json" transcript
  if [ ! -e "$file" ]; then
    report PASS pin "${bot}: no saved conversation yet"
    return
  fi
  # Never opened unless it is an ordinary file: a FIFO would block the reader.
  if [ ! -f "$file" ]; then
    report WARN pin "${bot}: the saved conversation file is not an ordinary file; the next session starts a fresh conversation"
    return
  fi
  # The daemon writes this when a new conversation was asked for: the pin is gone
  # on purpose, and the next message starts a conversation of its own.
  if jq -e 'type == "object" and .reset == true' "$file" >/dev/null 2>&1; then
    report PASS pin "${bot}: a new conversation starts on the next message"
    return
  fi
  transcript="$(jq -r '.transcript_path | strings' "$file" 2>/dev/null)"
  if [ -n "$transcript" ] && [ -f "$transcript" ]; then
    # Written by the daemon for /continue; the session that starts rewrites it.
    if jq -e '.source == "continue"' "$file" >/dev/null 2>&1; then
      report PASS pin "${bot}: the next message picks up a conversation chosen with /continue"
    else
      report PASS pin "${bot}: saved conversation found"
    fi
  else
    report WARN pin "${bot}: the saved conversation's transcript is missing; the next session starts a fresh conversation"
  fi
}

# What the bot's "projects" setting holds, and the checks of each folder in it.
# A project is a name and an absolute folder; "default" is the bot's own project.
check_projects() {
  local bot="$1" tag a b name path listed="" count=0
  local -a valid=()
  while IFS=$'\t' read -r tag a b; do
    case "$tag" in
      B) report WARN projects "${bot}: \"projects\" is not an object, so it is ignored" ;;
      N) report WARN projects "${bot}: project name ${a} is not valid (lower case letters, digits, - and _, at most 32, starting with a letter or digit), so it is ignored" ;;
      D) report WARN projects "${bot}: \"default\" is the bot's own project and cannot be listed in \"projects\", so that entry is ignored" ;;
      V) report WARN projects "${bot}: project ${a} must be an absolute folder path (got ${b}), so it is ignored" ;;
      P) valid+=("$a") ;;
    esac
  done < <(jq -r --arg b "$bot" '
    .[$b] | objects | .projects as $p
    | if $p == null then empty
      elif ($p | type) != "object" then "B"
      else ($p | to_entries[]
        | if (.key | test("\\A[a-z0-9][a-z0-9_-]{0,31}\\z")) | not then "N\t\(.key | @json)"
          elif .key == "default" then "D"
          elif (.value | type == "string" and startswith("/")) | not then "V\t\(.key)\t\(.value | @json)"
          else "P\t\(.key)" end)
      end' "$BOTS_FILE" 2>/dev/null)

  [ "${#valid[@]}" -gt 0 ] || return 0
  for name in "${valid[@]}"; do
    listed="${listed:+${listed}, }${name}"
    count=$((count + 1))
  done
  if [ "$count" -eq 1 ]; then
    report PASS projects "${bot}: 1 project besides default: ${listed}"
  else
    report PASS projects "${bot}: ${count} projects besides default: ${listed}"
  fi

  for name in "${valid[@]}"; do
    path="$(jq -r --arg b "$bot" --arg n "$name" '.[$b].projects[$n]' "$BOTS_FILE" 2>/dev/null)"
    if [ -d "$path" ]; then
      check_project "${bot} (project ${name})" "$path"
      check_trust "${bot} (project ${name})" "$path"
    else
      report WARN projects "${bot}: the folder of project ${name} does not exist (${path}); switching to it will fail"
    fi
  done
}

# The installed plugin ids (the keys of installed_plugins.json) as a JSON array.
# Fails when the file cannot be read as that.
installed_plugin_ids() {
  # Never opened unless it is an ordinary file: a FIFO would block the reader.
  [ -f "$INSTALLED_PLUGINS_FILE" ] || return 1
  jq -ec '.plugins | if type == "object" then keys else empty end' "$INSTALLED_PLUGINS_FILE" 2>/dev/null
}

# What a bot's "plugins" setting makes of the installed plugins. An entry is a
# full id (name@marketplace) or a bare name, which matches every installed id of
# that name; the Discord channel plugin is always kept.
check_plugins() {
  local bot="$1" kind ids tag value kept=""
  kind="$(jq -r --arg b "$bot" '.[$b] | objects
    | if has("plugins") then
        (.plugins | if type == "array" then (if all(.[]; type == "string") then "list" else "bad" end)
                    elif type == "null" then "absent" else "bad" end)
      else "absent" end' "$BOTS_FILE" 2>/dev/null)"

  case "$kind" in
    list) ;;
    bad)
      report WARN plugins "${bot}: \"plugins\" is not a list of names, so the bot is not restricted"
      return
      ;;
    *)
      report PASS plugins "${bot}: no restriction, every installed plugin is kept"
      return
      ;;
  esac

  if ! ids="$(installed_plugin_ids)"; then
    report WARN plugins "${bot}: the installed plugins cannot be read (${INSTALLED_PLUGINS_FILE}), so the \"plugins\" restriction is not applied"
    return
  fi

  # U<TAB><entry as JSON>: nothing installed matches it. K<TAB><n of m>: how many
  # installed plugins are kept. The channel plugin and remember are always kept.
  while IFS=$'\t' read -r tag value; do
    case "$tag" in
      U) report WARN plugins "${bot}: ${value} matches no installed plugin" ;;
      K) kept="$value" ;;
    esac
  done < <(jq -r --arg b "$bot" --argjson ids "$ids" '
    def name: split("@")[0];
    def matches($e; $id): $e == $id or (($e | contains("@") | not) and ($id | name) == $e);
    .[$b].plugins as $p
    | [$ids[] | . as $id | select($id == "discord@claude-plugins-official" or $id == "remember@claude-plugins-official" or ($p | any(matches(.; $id))))] as $kept
    | ($p[] | . as $e | select(($ids | any(matches($e; .))) | not) | "U\t\(@json)"),
      "K\t\($kept | length) of \($ids | length)"
  ' "$BOTS_FILE" 2>/dev/null)

  report PASS plugins "${bot}: keeps ${kept:-0 of 0} installed plugins"
}

# The remember plugin is required: it is what lets bots keep memory between
# conversations. Once per run, not per bot.
check_memory() {
  local ids settings="${HOME}/.claude/settings.json"
  if ! ids="$(installed_plugin_ids)"; then
    report WARN memory "the installed plugins cannot be read (${INSTALLED_PLUGINS_FILE}), so it cannot be told whether the remember plugin is installed"
    return
  fi
  if ! jq -e 'index("remember@claude-plugins-official")' <<<"$ids" >/dev/null 2>&1; then
    report FAIL memory "the remember plugin is not installed, so bots keep no memory between conversations. Install it: claude plugin install remember@claude-plugins-official"
    return
  fi
  # A missing, unreadable or invalid settings file, or anything but an ordinary
  # file, counts as "not turned off".
  if [ -f "$settings" ] \
    && jq -e '.enabledPlugins | objects | .["remember@claude-plugins-official"] == false' "$settings" >/dev/null 2>&1; then
    report FAIL memory "the remember plugin is installed but turned off in ${settings}, so bots keep no memory between conversations. Turn it on: claude plugin enable remember@claude-plugins-official"
    return
  fi
  report PASS memory "the remember plugin is installed and every bot session keeps it"
}

# new_conversation_after_hours: absent or null means a saved conversation never
# expires; a number above 0 is the limit; anything else is ignored, as the daemon
# does, and the owner should know that it is.
check_conversation() {
  local bot="$1" hours
  hours="$(jq -r --arg b "$bot" '.[$b] | objects
    | if has("new_conversation_after_hours") then
        (.new_conversation_after_hours
         | if . == null then "never"
           elif type == "number" and . > 0 and . < 1.7976931348623157e308 then "\(.)"
           else "invalid" end)
      else "never" end' "$BOTS_FILE" 2>/dev/null)"
  case "$hours" in
    never | "")
      report PASS conversation "${bot}: a saved conversation never expires"
      ;;
    invalid)
      report WARN conversation "${bot}: new_conversation_after_hours is not a number above 0, so it is ignored and the conversation never expires"
      ;;
    *)
      report PASS conversation "${bot}: a saved conversation unused for more than ${hours} hours starts a new one"
      ;;
  esac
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

# The notes waiting for a bot, the files in its notes folder that are not notes,
# and the notes the daemon set aside.
check_notes() {
  local LC_ALL=C
  local bot="$1" dir="${SENTINEL_DIR}/run/$1/notes" file note notes="" bad=0 failed=0
  local set_aside='^[0-9]{13}-[0-9a-f]{8}\.json\.failed$'
  # Names that start with a dot are notes being written; the pattern skips them.
  for file in "$dir"/*; do
    [ -e "$file" ] || [ -L "$file" ] || continue
    if [[ "${file##*/}" =~ $set_aside ]]; then
      failed=$((failed + 1))
    elif note="$(read_note "$file")"; then
      notes="${notes}${note}"$'\n'
    else
      bad=$((bad + 1))
    fi
  done

  if [ "$bad" -gt 0 ]; then
    report WARN notes "${bot}: ${bad} file(s) in run/${bot}/notes are not valid notes"
  elif [ -z "$notes" ]; then
    report PASS notes "${bot}: no notes pending"
  else
    report PASS notes "${bot}: $(jq -rs '"\(length) pending, next due \(map(.due) | min / 1000 | floor | strflocaltime("%Y-%m-%d %H:%M"))"' <<<"$notes")"
  fi
  if [ "$failed" -gt 0 ]; then
    report WARN notes "${bot}: ${failed} note(s) were set aside after failed wakes (run/${bot}/notes/*.failed)"
  fi
}

# What becomes of a message another Claude Code session sends to the bot.
check_sessions() {
  local bot="$1" setting
  setting="$(jq -r --arg b "$bot" '.[$b] | objects | .session_messages
    | if . == "accept" or . == "refuse" then . else "default" end' "$BOTS_FILE" 2>/dev/null)"
  case "$setting" in
    accept) report PASS sessions "${bot}: messages from your other sessions are delivered" ;;
    refuse) report PASS sessions "${bot}: messages from other sessions are refused" ;;
    *) report WARN sessions "${bot}: a message from a session in another permission mode waits in a dialog nobody sees; set session_messages to \"accept\" or \"refuse\" in bots.json" ;;
  esac
}

check_relay() {
  local bot relaying="" version
  if [ "$REGISTRY_OK" != "true" ]; then
    report WARN relay "not checked: bots.json could not be read"
    return
  fi
  for bot in "${BOTS[@]}"; do
    if jq -e --arg b "$bot" '.[$b] | objects | .permission_mode
      | . != null and . != "bypass" and . != "bypassPermissions"' "$BOTS_FILE" >/dev/null 2>&1; then
      relaying="${relaying} ${bot}"
    fi
  done
  if [ -z "$relaying" ]; then
    report PASS relay "no bot needs permission prompts relayed"
  elif skip_service; then
    report WARN relay "skipped"
  else
    version="$("$(claude_bin)" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)"
    if [ -z "$version" ]; then
      report WARN relay "could not read the claude version; relaying prompts needs ${RELAY_MIN_VERSION} or later (${relaying# })"
    elif version_older "$version" "$RELAY_MIN_VERSION"; then
      report WARN relay "claude ${version} is older than ${RELAY_MIN_VERSION}, so permission prompts of${relaying} are not relayed; update Claude Code"
    else
      report PASS relay "claude ${version} relays permission prompts"
    fi
  fi
}

check_logs() {
  local mode file found=0
  if [ ! -d "$LOGS_DIR" ]; then
    report FAIL logs "${LOGS_DIR} is missing (it must exist with mode 0700); run /update"
    return
  fi
  mode="$(file_mode "$LOGS_DIR")"
  if [ "$mode" != "700" ] && ! on_windows; then
    report FAIL logs "${LOGS_DIR} is mode ${mode}, must be 0700 (chmod 700 ${LOGS_DIR})"
    found=1
  fi
  while IFS= read -r -d '' file; do
    # -q: the matched text must never be printed.
    LC_ALL=C grep -aqE "$TOKEN_RE" "$file" 2>/dev/null
    case $? in
      0)
        report FAIL logs "${file} contains a token-shaped string: reset that bot's token in the Discord Developer Portal, update bots.json, delete the file"
        found=1
        ;;
      1) ;;
      *)
        report WARN logs "${file} could not be read"
        found=1
        ;;
    esac
  done < <(find "$LOGS_DIR" -type f -print0 2>/dev/null)
  if [ "$found" = "0" ]; then
    report PASS logs "logs are private and hold no token"
  fi
}

check_online() {
  local bot="$1" token code
  token="$(jq -r --arg b "$bot" '.[$b].token | strings' "$BOTS_FILE" 2>/dev/null)"
  # The characters refused here could change the meaning of the curl config line.
  local token_re='^[^[:space:]"\\]+$'
  if [[ ! "$token" =~ $token_re ]]; then
    report FAIL online "${bot}: the token is missing or malformed"
    return
  fi
  # The header goes through stdin so the token is not in the process list.
  code="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 \
    --config - https://discord.com/api/v10/users/@me 2>/dev/null \
    < <(printf 'header = "Authorization: Bot %s"\n' "$token"))" || code="000"
  case "$code" in
    200) report PASS online "${bot}: Discord accepts the token" ;;
    401) report FAIL online "${bot}: token rejected by Discord; reset it in the Developer Portal and update bots.json" ;;
    *) report WARN online "${bot}: could not verify the token (HTTP ${code})" ;;
  esac
}

BOTS=()
if have jq && is_json_object "$BOTS_FILE"; then
  while IFS= read -r name; do
    BOTS+=("$name")
  done < <(valid_bot_names)
fi

check_deps
check_service
check_version
check_registry
check_memory
SCREENS="$(screen -ls 2>/dev/null)"
for bot in "${BOTS[@]}"; do
  # An entry that is not an object is already reported by the registry check.
  jq -e --arg b "$bot" '.[$b] | type == "object"' "$BOTS_FILE" >/dev/null 2>&1 || continue
  project="$(bot_project "$bot")"
  check_project "$bot" "$project"
  check_trust "$bot" "$project"
  check_projects "$bot"
  check_personality "$bot"
  check_lock "$bot"
  check_pin "$bot"
  check_plugins "$bot"
  check_conversation "$bot"
  check_notes "$bot"
  check_sessions "$bot"
  if [ "$ONLINE" = "true" ]; then
    check_online "$bot"
  fi
done
check_relay
check_logs

if [ "$FAILED" = "true" ]; then
  exit 1
fi
exit 0
