#!/bin/bash
# Installs or removes the dev.tau.cli-token-refresh LaunchAgent. Run outside the Pi sandbox.
set -euo pipefail

SOURCE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LABEL="dev.tau.cli-token-refresh"
APP_DIR="${HOME}/Library/Application Support/tau/cli-token-refresh"
# macOS names the background item after this file.
SCRIPT_FILE="${APP_DIR}/Tau"
CONFIG_FILE="${APP_DIR}/config.json"
LOG_DIR="${HOME}/Library/Logs/tau"
LOG_FILE="${LOG_DIR}/cli-token-refresh.log"
PLIST_FILE="${HOME}/Library/LaunchAgents/${LABEL}.plist"
DOMAIN="gui/$(/usr/bin/id -u)"

usage() {
  cat <<EOF
Install the ${LABEL} LaunchAgent, which refreshes pup, tdc, and sentry tokens every minute.

Usage:
  install.sh [--uninstall]

Installs:
  ${SCRIPT_FILE}
  ${CONFIG_FILE} (created from tools on PATH when missing)
  ${PLIST_FILE}

Logs go to ${LOG_FILE}.
EOF
}

main() {
  case "${1:-}" in
    "") install ;;
    --uninstall) uninstall ;;
    -h | --help) usage ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
}

install() {
  /bin/mkdir -p "$APP_DIR" "$LOG_DIR" "$(dirname "$PLIST_FILE")"
  /usr/bin/install -m 755 "${SOURCE_DIR}/refresh.sh" "$SCRIPT_FILE"
  if [[ -f "$CONFIG_FILE" ]]; then
    echo "Keeping existing config: ${CONFIG_FILE}"
  else
    write_config
    echo "Created config: ${CONFIG_FILE}"
  fi
  /bin/cat "$CONFIG_FILE"

  write_plist
  /usr/bin/plutil -lint "$PLIST_FILE" >/dev/null
  /bin/launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  /bin/launchctl bootstrap "$DOMAIN" "$PLIST_FILE"
  echo "Loaded ${LABEL}. Current token state:"
  "$SCRIPT_FILE" --dry-run || echo "Fix the reported problems in ${CONFIG_FILE}; the agent rereads it on each run." >&2
}

uninstall() {
  /bin/launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  /bin/rm -f "$PLIST_FILE"
  /bin/rm -rf "$APP_DIR"
  echo "Removed ${LABEL}. Logs remain in ${LOG_FILE}."
}

# Records each tool's current PATH location. Tools that are not found are left out and skipped.
write_config() {
  local tool path args=()
  for tool in pup tdc node sentry; do
    if path="$(command -v "$tool")" && [[ "$path" == /* ]]; then
      args+=(--arg "$tool" "$path")
    else
      echo "Warning: ${tool} not found on PATH; leaving it out of the config." >&2
    fi
  done
  /usr/bin/jq -n ${args[@]+"${args[@]}"} '$ARGS.named' >"$CONFIG_FILE"
}

write_plist() {
  /bin/cat >"$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>Program</key>
  <string>${SCRIPT_FILE}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>PATH</key>
    <string>/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
EOF
}

main "$@"
