#!/usr/bin/env bash
# Reproduce the TouchKio render freeze by cycling the display with wlopm, running the app from source.
#
# Usage: scripts/freeze-repro.sh [cycles] [-- extra touchkio/electron args]
#   env OFF_TIMES  space separated display-off durations in seconds, cycled (default "5 30 130 15 90")
#   env IDLE_DELAY seconds until the view is idled while the display is off (app default 600)
#   env SETTLE     seconds to watch after each wake (default 25)
#   env WAKE       wlopm | touch | mixed: wake via wlopm, via an injected tap (swayidle resume + TouchKio touch
#                  handler, like a real wake), or alternate (default mixed)
#
# Before starting, navigate the kiosk to a heavy page (go2rtc cameras / history graphs) or pass
#   -- --web-url=https://<ha>/<camera-dashboard>
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
CYCLES="${1:-20}"
shift || true
[ "${1:-}" = "--" ] && shift
EXTRA=("$@")
OFF_TIMES=(${OFF_TIMES:-5 30 130 15 90})
IDLE_DELAY="${IDLE_DELAY:-120}"
SETTLE="${SETTLE:-25}"
WAKE="${WAKE:-mixed}"
LOG="$HOME/.config/touchkio/logs/main.log"
OUT="${OUT:-$REPO/scripts/repro-$(date +%Y%m%d-%H%M%S)}"
OUTPUT="$(wlopm | awk 'NR==1{print $1}')"
mkdir -p "$OUT"

if systemctl --user is-active --quiet touchkio.service || pgrep -f "/usr/lib/touchkio/touchkio" >/dev/null; then
  echo "The installed TouchKio is running; stop it first: systemctl --user stop touchkio.service" >&2
  exit 1
fi

export DISPLAY="${DISPLAY:-:0}" WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-0}"
export TOUCHKIO_IDLE_DELAY="$IDLE_DELAY" TOUCHKIO_DEBUG_TICKER=1 ELECTRON_ENABLE_LOGGING=1

wlopm --on '*'
START="[$(date '+%Y-%m-%d %H:%M:%S')"
cd "$REPO" || exit 1
if pgrep -f "[n]ode_modules/electron/dist/electron \." >/dev/null; then
  echo "A TouchKio instance from source is already running; stop it first" >&2
  exit 1
fi
# Launch directly (no subshell), so APP_PID is Electron itself and cleanup really stops it
node_modules/electron/dist/electron . "${EXTRA[@]}" >"$OUT/stdout.log" 2>"$OUT/chromium.log" &
APP_PID=$!
trap 'kill $APP_PID 2>/dev/null; wait $APP_PID 2>/dev/null; wlopm --on "*"; cp -f "$LOG" "$OUT/main.log"; echo "Results: $OUT"' EXIT

echo "Waiting for the dashboard to load ..."
loaded=0
for _ in $(seq 90); do
  # main.log is rotated on start: only accept a log whose first line is from this run
  [[ "$(head -c 20 "$LOG" 2>/dev/null)" > "$START" || "$(head -c 20 "$LOG" 2>/dev/null)" == "$START" ]] &&
    grep -q "Update View: .* (1)" "$LOG" && loaded=1 && break
  kill -0 $APP_PID 2>/dev/null || break
  sleep 1
done
[ $loaded = 1 ] || { echo "App did not load (see $OUT/chromium.log)" >&2; exit 1; }
sleep 20

for c in $(seq 1 "$CYCLES"); do
  kill -0 $APP_PID 2>/dev/null || { echo "App exited" | tee -a "$OUT/summary.txt"; break; }
  off="${OFF_TIMES[$(((c - 1) % ${#OFF_TIMES[@]}))]}"
  mark=$(wc -l <"$LOG")
  how="$WAKE"; [ "$how" = mixed ] && how=$([ $((c % 2)) = 1 ] && echo touch || echo wlopm)
  printf "[%s] cycle %d: off %ss, wake %s ... " "$(date +%T)" "$c" "$off" "$how" | tee -a "$OUT/summary.txt"
  wlopm --off '*'; sleep "$off"
  if [ "$how" = touch ]; then
    python3 -I "$REPO/scripts/touch-tap.py" >/dev/null
    sleep 2; wlopm | grep -q " on" || { echo -n "(tap did not wake, wlopm fallback) " | tee -a "$OUT/summary.txt"; wlopm --on '*'; }
  else
    wlopm --on '*'
  fi

  # Compositor ground truth: does the screen content change after wake?
  sleep 3; grim -o "$OUTPUT" "$OUT/c$c-a.png" 2>/dev/null
  sleep 3; grim -o "$OUTPUT" "$OUT/c$c-b.png" 2>/dev/null
  sleep "$SETTLE"
  same=$(cmp -s "$OUT/c$c-a.png" "$OUT/c$c-b.png" && echo "static" || echo "changing")
  stalls=$(tail -n +"$mark" "$LOG" | grep -c "View Watchdog.*no frame")
  recovered=$(tail -n +"$mark" "$LOG" | grep -o "recovered via '[a-z]*'\|reloading stalled view" | sort -u | tr '\n' ' ')
  echo "screen $same, stalls $stalls ${recovered}" | tee -a "$OUT/summary.txt"
  [ "$same" = "changing" ] && [ "$stalls" = 0 ] && rm -f "$OUT/c$c-a.png" "$OUT/c$c-b.png"
done
