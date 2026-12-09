#!/usr/bin/env bash
# Reproduce the TouchKio freeze on page switches: fresh app start (like a service restart), then tap through
# Home Assistant sidebar entries with injected touches, checking every step.
#
# Usage: scripts/nav-repro.sh [rounds] [-- extra touchkio/electron args]
#   env DWELL  seconds to stay on each page (default 10)
#   env HOLD   seconds to keep watching a frozen app before restarting it (default 60)
#
# Sidebar positions are screen pixels of the current HA layout (1280x720, zoom 125%, as after a TouchKio
# start with changed arguments, which resets the zoom to --web-zoom).
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
ROUNDS="${1:-5}"
shift || true
[ "${1:-}" = "--" ] && shift
EXTRA=("$@")
DWELL="${DWELL:-10}"
HOLD="${HOLD:-60}"
LOG="$HOME/.config/touchkio/logs/main.log"
OUT="${OUT:-$REPO/scripts/nav-$(date +%Y%m%d-%H%M%S)}"
OUTPUT="$(wlopm | awk 'NR==1{print $1}')"
mkdir -p "$OUT"

# Steps come from a file (env STEPS_FILE, default scripts/nav-steps.txt, not committed), one per line:
#   name:x:y:expected url fragment (empty = any change)
# Example:
#   Overview:90:105:lovelace
#   Energy:95:270:
STEPS_FILE="${STEPS_FILE:-$REPO/scripts/nav-steps.txt}"
if [ ! -r "$STEPS_FILE" ]; then
  echo "No steps file: $STEPS_FILE (see the comment above STEPS_FILE in $0)" >&2
  exit 1
fi
mapfile -t STEPS < <(grep -vE '^\s*(#|$)' "$STEPS_FILE")

if systemctl --user is-active --quiet touchkio.service || pgrep -f "/usr/lib/touchkio/touchkio" >/dev/null; then
  echo "The installed TouchKio is running; stop it first: systemctl --user stop touchkio.service" >&2
  exit 1
fi
if pgrep -f "[n]ode_modules/electron/dist/electron \." >/dev/null; then
  echo "A TouchKio instance from source is already running; stop it first" >&2
  exit 1
fi
export DISPLAY="${DISPLAY:-:0}" WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-0}"
export TOUCHKIO_DEBUG_TICKER=1 ELECTRON_ENABLE_LOGGING=1
cd "$REPO" || exit 1

APP_PID=""
stop_app() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null && wait "$APP_PID" 2>/dev/null
  APP_PID=""
}
trap 'stop_app; echo "Results: $OUT"' EXIT

# Screen pixel -> raw touch panel coordinates (720x1280 panel, identity calibration, labwc applies transform 270)
tap_screen() {
  python3 -I "$REPO/scripts/touch-tap.py" /dev/input/event5 $(((720 - $2) * 719 / 720)) $(($1 * 1279 / 1280)) >/dev/null
}

start_app() {
  local round=$1 start
  wlopm --on '*'
  start="[$(date '+%Y-%m-%d %H:%M:%S')"
  node_modules/electron/dist/electron . "${EXTRA[@]}" >"$OUT/r$round-stdout.log" 2>"$OUT/r$round-chromium.log" &
  APP_PID=$!
  for _ in $(seq 90); do
    local first
    first="$(head -c 20 "$LOG" 2>/dev/null)"
    [[ "$first" > "$start" || "$first" == "$start" ]] && grep -q "Update View: .* (1)" "$LOG" && return 0
    kill -0 "$APP_PID" 2>/dev/null || return 1
    sleep 1
  done
  return 1
}

for r in $(seq 1 "$ROUNDS"); do
  echo "== round $r ($(date +%T))" | tee -a "$OUT/summary.txt"
  start_app "$r" || { echo "app did not load" | tee -a "$OUT/summary.txt"; stop_app; continue; }
  sleep 8
  frozen=0
  for s in "${!STEPS[@]}"; do
    IFS=: read -r name x y expect <<<"${STEPS[$s]}"
    mark=$(($(wc -l <"$LOG") + 1))
    before=$(grep -o "Navigate: view 1 [^ ]*" "$LOG" | tail -1)
    tap_screen "$x" "$y"
    sleep "$DWELL"
    new=$(tail -n +"$mark" "$LOG")
    after=$(grep -o "Navigate: view 1 [^ ]*" "$LOG" | tail -1)
    url=${after#Navigate: view 1 }
    if [ -n "$expect" ]; then [[ "$url" == *"$expect"* ]] && nav=ok || nav=FAIL; else [ "$after" != "$before" ] && nav=ok || nav=FAIL; fi
    lost=$(grep -c "Input Check" <<<"$new")
    stalls=$(grep -c "View Watchdog.*no frame" <<<"$new")
    pending=$(grep -c "Network Pending" <<<"$new")
    shot="$OUT/r$r-s$((s + 1))"
    grim -o "$OUTPUT" "$shot-a.png" 2>/dev/null; sleep 2; grim -o "$OUTPUT" "$shot-b.png" 2>/dev/null
    screen=$(cmp -s "$shot-a.png" "$shot-b.png" && echo STATIC || echo changing)
    rm -f "$shot-b.png"
    line="  step $((s + 1)) $name: nav $nav ($url), input-lost $lost, stalls $stalls, net-pending $pending, screen $screen"
    echo "$line" | tee -a "$OUT/summary.txt"
    if [ "$nav" = FAIL ] || [ "$lost" != 0 ] || [ "$stalls" != 0 ] || [ "$screen" = STATIC ]; then
      frozen=1
      echo "  -> problem detected, watching ${HOLD}s before restart" | tee -a "$OUT/summary.txt"
      sleep "$HOLD"
      tap_screen 150 450 # empty sidebar space: is input still dead?
      sleep 3
      grim -o "$OUTPUT" "$shot-hold.png" 2>/dev/null
      break
    fi
  done
  stop_app
  cp -f "$LOG" "$OUT/r$r-main.log"
  [ "$frozen" = 1 ] && echo "  round $r: FROZE" | tee -a "$OUT/summary.txt"
done
