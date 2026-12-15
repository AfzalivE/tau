#!/bin/bash
# Refreshes pup, tdc, and sentry OAuth tokens outside the Pi sandbox.
# The dev.tau.cli-token-refresh LaunchAgent runs the installed copy every minute.
set -euo pipefail

APP_DIR="${HOME}/Library/Application Support/tau/cli-token-refresh"
CONFIG_FILE="${APP_DIR}/config.json"
STATE_DIR="${APP_DIR}/state"
LOG_FILE="${HOME}/Library/Logs/tau/cli-token-refresh.log"
TDC_CONFIG_FILE="${HOME}/.config/comms-cli/config.json"
JQ=/usr/bin/jq

PUP_REFRESH_BEFORE=$((10 * 60))
TDC_REFRESH_BEFORE=60
SENTRY_REFRESH_BEFORE=$((3 * 24 * 60 * 60))
MAX_CHECK_INTERVAL=$((60 * 60))
COMMAND_TIMEOUT=120

DRY_RUN=0
NOW=0

usage() {
  cat <<'EOF'
Refresh pup, tdc, and sentry tokens before they expire.

Usage:
  refresh.sh [--dry-run] [--config FILE]

Options:
  --dry-run      Report token expiry and planned refreshes without running refresh
                 commands or writing state
  --config FILE  Read tool paths from FILE instead of the installed config.json
EOF
}

main() {
  parse_args "$@"
  NOW="$(/bin/date +%s)"
  ((DRY_RUN)) || /bin/mkdir -p "$STATE_DIR"

  if ! "$JQ" -e 'type == "object"' "$CONFIG_FILE" >/dev/null; then
    report_failure config "Invalid or missing config: ${CONFIG_FILE}"
    return 1
  fi
  clear_failure config

  local failed=0
  run_tool pup refresh_pup || failed=1
  run_tool tdc refresh_tdc || failed=1
  run_tool sentry refresh_sentry || failed=1
  return "$failed"
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --config)
        [[ $# -ge 2 ]] || {
          usage >&2
          exit 2
        }
        CONFIG_FILE="$2"
        shift 2
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        usage >&2
        exit 2
        ;;
    esac
  done
}

# Runs one tool's refresh function when the tool is configured and reports a failure once per failure streak.
run_tool() {
  local tool="$1" refresh="$2"
  configured "$tool" || return 0
  if "$refresh"; then
    clear_failure "$tool"
  else
    report_failure "$tool" "Could not refresh the ${tool} token. See ${LOG_FILE}."
    return 1
  fi
}

refresh_pup() {
  local pup
  pup="$(tool_path pup)" || return 1
  refresh_token pup "$PUP_REFRESH_BEFORE" pup_expires_at "$pup" auth refresh
}

refresh_tdc() {
  local node tdc
  node="$(tool_path node)" || return 1
  tdc="$(tool_path tdc)" || return 1
  # `tdc auth status` refreshes the token only in its last minute.
  refresh_token tdc "$TDC_REFRESH_BEFORE" tdc_expires_at "$node" "$tdc" auth status
}

refresh_sentry() {
  local sentry
  sentry="$(tool_path sentry)" || return 1
  refresh_token sentry "$SENTRY_REFRESH_BEFORE" sentry_expires_at "$sentry" auth refresh --force
}

# Runs the refresh command when the token expires within `threshold` seconds, then confirms the new expiry.
refresh_token() {
  local tool="$1" threshold="$2" read_expiry="$3"
  shift 3
  is_due "$tool" || return 0

  local expires_at
  expires_at="$("$read_expiry")" || return 1
  if ((expires_at - NOW <= threshold)); then
    if ((DRY_RUN)); then
      log "${tool}: would refresh; token expires at $(format_epoch "$expires_at")"
      return 0
    fi
    if ! with_timeout "$@" >/dev/null; then
      log "${tool}: refresh command failed: $*"
      return 1
    fi
    expires_at="$("$read_expiry")" || return 1
    if ((expires_at - NOW <= threshold)); then
      log "${tool}: refresh did not extend the token; it expires at $(format_epoch "$expires_at")"
      return 1
    fi
    log "${tool}: refreshed; token expires at $(format_epoch "$expires_at")"
  elif ((DRY_RUN)); then
    log "${tool}: token expires at $(format_epoch "$expires_at")"
  fi
  schedule_next_check "$tool" "$expires_at" "$threshold"
}

pup_expires_at() {
  local pup status expires_at
  pup="$(tool_path pup)" || return 1
  status="$(with_timeout "$pup" auth status)" || {
    log "pup: auth status failed"
    return 1
  }
  expires_at="$("$JQ" -er '.expires_at | strings' <<<"$status")" || {
    log "pup: auth status has no expires_at; run 'pup auth login'"
    return 1
  }
  iso_to_epoch "$expires_at" || {
    log "pup: unknown expires_at format: ${expires_at}"
    return 1
  }
}

tdc_expires_at() {
  "$JQ" -e '[.users[]?.accessTokenExpiresAt | numbers] | min | values / 1000 | floor' \
    "$TDC_CONFIG_FILE" || {
    log "tdc: ${TDC_CONFIG_FILE} has no users[].accessTokenExpiresAt; run 'tdc auth login'"
    return 1
  }
}

sentry_expires_at() {
  local sentry status
  sentry="$(tool_path sentry)" || return 1
  status="$(with_timeout "$sentry" auth status --json)" || {
    log "sentry: auth status failed"
    return 1
  }
  "$JQ" -e '.token.expiresAt | numbers / 1000 | floor' <<<"$status" || {
    log "sentry: auth status has no token.expiresAt; run 'sentry auth login'"
    return 1
  }
}

configured() {
  "$JQ" -e --arg tool "$1" 'has($tool)' "$CONFIG_FILE" >/dev/null
}

tool_path() {
  local path
  path="$("$JQ" -r --arg tool "$1" '.[$tool] // empty | strings' "$CONFIG_FILE")"
  if [[ "$path" != /* || ! -x "$path" ]]; then
    log "$1: config value is not an absolute executable path: '${path}'"
    return 1
  fi
  printf '%s\n' "$path"
}

is_due() {
  ((DRY_RUN)) && return 0
  local file="${STATE_DIR}/$1.next-check" next_check
  [[ -f "$file" ]] || return 0
  next_check="$(<"$file")"
  [[ "$next_check" =~ ^[0-9]+$ ]] || return 0
  ((NOW >= next_check))
}

# Checks again shortly before the refresh window, and at least hourly in case the token changes elsewhere.
schedule_next_check() {
  ((DRY_RUN)) && return 0
  local tool="$1" expires_at="$2" threshold="$3"
  local next_check=$((expires_at - threshold))
  ((next_check <= NOW + MAX_CHECK_INTERVAL)) || next_check=$((NOW + MAX_CHECK_INTERVAL))
  printf '%s\n' "$next_check" >"${STATE_DIR}/${tool}.next-check"
}

# Notifies only for the first failure until the tool succeeds again.
report_failure() {
  local name="$1" message="$2"
  log "${name}: ${message}"
  ((DRY_RUN)) && return 0
  local marker="${STATE_DIR}/${name}.failed"
  [[ -f "$marker" ]] && return 0
  : >"$marker"
  /usr/bin/osascript \
    -e 'on run argv' \
    -e 'display notification (item 2 of argv) with title (item 1 of argv)' \
    -e 'end run' \
    "CLI token refresh" "$message" >/dev/null || log "notification failed"
}

clear_failure() {
  ((DRY_RUN)) && return 0
  local marker="${STATE_DIR}/$1.failed"
  if [[ -f "$marker" ]]; then
    /bin/rm -f "$marker"
    log "$1: recovered"
  fi
}

# Kills a command that does not finish within COMMAND_TIMEOUT seconds.
with_timeout() {
  /usr/bin/perl -e 'alarm shift; exec @ARGV or die "exec $ARGV[0]: $!\n"' "$COMMAND_TIMEOUT" "$@"
}

iso_to_epoch() {
  local pattern='^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$'
  [[ "$1" =~ $pattern ]] || return 1
  local time="${BASH_REMATCH[1]}" offset="${BASH_REMATCH[3]}"
  [[ "$offset" == Z ]] && offset=+0000
  /bin/date -j -f '%Y-%m-%dT%H:%M:%S%z' "${time}${offset/:/}" +%s
}

format_epoch() {
  /bin/date -r "$1" '+%Y-%m-%d %H:%M:%S %Z'
}

log() {
  printf '%s %s\n' "$(/bin/date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >&2
}

main "$@"
