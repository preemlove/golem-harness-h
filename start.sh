#!/bin/bash
# start.sh <port> [name] — the one-command session opener with a crash WATCHDOG.
#   bash start.sh 59009            (run in background: the loop relaunches the bot if it dies)
#   bash start.sh 59009 Sonnet     (name the in-game avatar — any model can don the body)
#   MC_USER=Sonnet bash start.sh 59009   (env form works too; the arg wins if both given)
#   touch stop.flag                (ends the watchdog after the current process exits)
# NB on skins: offline-mode LAN servers derive the skin from the offline UUID (default
# Steve/Alex family) — the CLIENT cannot push a custom skin. Naming after a premium account
# only shows that account's skin on servers running a skin plugin (e.g. SkinsRestorer).
# First launch TRUNCATES bot.log (fresh session); watchdog relaunches APPEND, so a log-tailing
# Monitor survives. On a crash-relaunch the server chat seq RESETS — the "[event] reborn" line
# below wakes the Monitor so the driver knows to reset heartbeat_cursor.txt and /boot again.
set -euo pipefail

PORT=${1:?usage: bash start.sh <LAN port> [name]}
export PATH="/c/Program Files/nodejs:$PATH"
cd "$(dirname "$0")"

PID_FILE=".bot.pid"

# Capture caller-exported MC_USER before loading .env so exported env wins over .env
HAS_EXPORTED_MC_USER=0
if [ "${MC_USER+x}" = "x" ]; then
  HAS_EXPORTED_MC_USER=1
  EXPORTED_MC_USER="$MC_USER"
fi

# Safely parse .env lines as KEY=VALUE assignments without dot-sourcing or executing code
load_dotenv_safe() {
  local env_file="$1"
  [ -f "$env_file" ] || return 0
  while IFS= read -r raw_line || [ -n "$raw_line" ]; do
    local line="${raw_line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -z "$line" ] && continue
    case "$line" in
      \#*) continue ;;
    esac
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      if [ "$key" = "MC_USER" ] && [ "$HAS_EXPORTED_MC_USER" -eq 1 ]; then
        continue
      fi
      export "$key=$val"
    fi
  done < "$env_file"
}

load_dotenv_safe ".env"

if [ -n "${2:-}" ]; then
  NAME="$2"
elif [ "$HAS_EXPORTED_MC_USER" -eq 1 ] && [ -n "$EXPORTED_MC_USER" ]; then
  NAME="$EXPORTED_MC_USER"
elif [ -n "${MC_USER:-}" ]; then
  NAME="$MC_USER"
else
  NAME="Claude"
fi

stop_tracked_bot() {
  if [ -f "$PID_FILE" ]; then
    local old_pid
    old_pid=$(cat "$PID_FILE" 2>/dev/null || true)
    if [[ "$old_pid" =~ ^[0-9]+$ ]] && kill -0 "$old_pid" 2>/dev/null; then
      kill "$old_pid" 2>/dev/null || true
      sleep 0.5
      if kill -0 "$old_pid" 2>/dev/null; then
        kill -9 "$old_pid" 2>/dev/null || true
      fi
    fi
    rm -f "$PID_FILE"
  fi
}

cleanup() {
  rm -f "$PID_FILE"
}
trap cleanup EXIT

stop_tracked_bot
rm -f stop.flag
echo 0 > heartbeat_cursor.txt
echo "[start] bot '$NAME' on port $PORT (watchdog armed; 'touch stop.flag' to end)"

first=1
while [ ! -f stop.flag ]; do
  bot_exit=0
  if [ "$first" -eq 1 ]; then
    first=0
    MC_HOST=localhost MC_PORT="$PORT" MC_VERSION=auto MC_USER="$NAME" node bot.js > bot.log 2>&1 &
  else
    MC_HOST=localhost MC_PORT="$PORT" MC_VERSION=auto MC_USER="$NAME" node bot.js >> bot.log 2>&1 &
  fi
  bot_pid=$!
  echo "$bot_pid" > "$PID_FILE"
  wait "$bot_pid" || bot_exit=$?
  rm -f "$PID_FILE"

  [ -f stop.flag ] && break
  echo "[event] reborn — bot process died (exit=$bot_exit), watchdog relaunching in 3s (reset heartbeat cursor + /boot)" >> bot.log
  sleep 3
done

echo "[start] watchdog ended"
