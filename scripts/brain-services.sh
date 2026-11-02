#!/bin/bash
# Manage Second Brain background workers as launchd user agents (the API dev server is NOT managed here).
# Usage: scripts/brain-services.sh install|start|stop|restart|status|rotate|uninstall [worker|evaluate|research|voice|deepdive]
# All five services (including deepdive) are in the default set, so install/start cover them and they start at login.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
NODE_BIN="$(dirname "$(command -v node || echo /opt/homebrew/opt/node@24/bin/node)")"
DOMAIN="gui/$(id -u)"
# label  script
SERVICES=("org.secondbrain.worker:worker.ts" "org.secondbrain.evaluate:evaluation-worker.ts" "org.secondbrain.research:research-worker.ts" "org.secondbrain.voice:voice/voice-server.ts" "org.secondbrain.deepdive:deep-dive-worker.ts")
# Optional services: only acted on when named as the 2nd argument (none at the moment).
OPTIONAL=()

plist() { # label script
  local label=$1 script=$2 name=${1##*.}
  # Workers: always restart. Voice: restart only on a non-zero exit (crash); "already running" exits 0
  # via VOICE_LOCKED_EXIT_CODE=0, so it never restart-loops against the single-instance lock.
  # .env (VOICE_TOKEN etc.) is read by the service itself via dotenv; secrets never go into the plist.
  local keepalive='<true/>' extra_env=''
  if [ "$name" = voice ]; then
    keepalive='<dict><key>SuccessfulExit</key><false/></dict>'
    extra_env='<key>VOICE_LOCKED_EXIT_CODE</key><string>0</string>'
  fi
  cat <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$ROOT/node_modules/.bin/tsx</string>
    <string>apps/api/src/$script</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$NODE_BIN:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>$extra_env</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>$keepalive
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$ROOT/logs/$name.log</string>
  <key>StandardErrorPath</key><string>$ROOT/logs/$name.log</string>
</dict>
</plist>
P
}

install() {
  mkdir -p "$ROOT/logs" "$AGENTS"
  for s in "${SERVICES[@]}"; do plist "${s%%:*}" "${s##*:}" > "$AGENTS/${s%%:*}.plist"; plutil -lint -s "$AGENTS/${s%%:*}.plist"; done
  echo "Installed plists in $AGENTS"
}
start() {
  for s in "${SERVICES[@]}"; do l=${s%%:*}
    [ -f "$AGENTS/$l.plist" ] || plist "$l" "${s##*:}" > "$AGENTS/$l.plist"
    if launchctl print "$DOMAIN/$l" >/dev/null 2>&1; then echo "$l already loaded"; else launchctl bootstrap "$DOMAIN" "$AGENTS/$l.plist" && echo "started $l"; fi
  done
}
wait_unloaded() { # bootout can return before launchd removes the job; wait (max STOP_WAIT_S, default 90 s)
  local i=0 max=${STOP_WAIT_S:-90}
  while launchctl print "$DOMAIN/$1" >/dev/null 2>&1; do
    i=$((i+1)); [ "$i" -gt $((max*2)) ] && { echo "$1 still loaded after ${max}s" >&2; return 1; }; sleep 0.5
  done
}
stop() { # bootout sends SIGTERM; workers finish their current job then exit; voice stops whisper/piper first
  for s in "${SERVICES[@]}"; do l=${s%%:*}
    if launchctl print "$DOMAIN/$l" >/dev/null 2>&1; then launchctl bootout "$DOMAIN/$l" || true; wait_unloaded "$l" && echo "stopped $l"; else echo "$l not loaded"; fi
  done
}
verify_loaded() { # after bootstrap, confirm launchd has the job and it has a pid (max ~15 s)
  local i pid
  for i in $(seq 30); do
    pid=$(launchctl print "$DOMAIN/$1" 2>/dev/null | awk '/^\tpid =/{print $3}')
    [ -n "$pid" ] && { echo "$1 running, pid=$pid"; return 0; }; sleep 0.5
  done
  echo "WARNING: $1 not running after start" >&2; return 1
}
status() {
  for s in "${SERVICES[@]}"; do l=${s%%:*}
    if launchctl print "$DOMAIN/$l" >/dev/null 2>&1; then
      pid=$(launchctl print "$DOMAIN/$l" | awk '/^\tpid =/{print $3}'); echo "$l: loaded, pid=${pid:-none}"
    else echo "$l: not loaded"; fi
  done
}
# Optional 2nd arg limits the command to one service: worker | evaluate | research | voice
if [ -n "${2:-}" ]; then
  match=(); for s in "${SERVICES[@]}" ${OPTIONAL[@]+"${OPTIONAL[@]}"}; do [ "${s%%:*}" = "org.secondbrain.$2" ] && match+=("$s"); done
  [ ${#match[@]} -eq 1 ] || { echo "Unknown service: $2 (worker|evaluate|research|voice|deepdive)"; exit 2; }
  SERVICES=("${match[@]}")
fi
case "${1:-status}" in
  install) install ;; start) start ;; stop) stop ;; restart) stop && start && for s in "${SERVICES[@]}"; do verify_loaded "${s%%:*}"; done ;; status) status ;;
  rotate) cd "$ROOT" && "$ROOT/node_modules/.bin/tsx" apps/api/src/log-rotate.ts ;;
  uninstall) stop; for s in "${SERVICES[@]}"; do rm -f "$AGENTS/${s%%:*}.plist"; done; echo "plists removed" ;;
  *) echo "Usage: $0 install|start|stop|restart|status|rotate|uninstall"; exit 2 ;;
esac
