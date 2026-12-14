#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# End-to-end repro of the GTK3 ATK key-snooper use-after-free.
# Needs: Xvfb, dbus-run-session, at-spi2-core (bus launcher + registryd),
# xdotool, gcc, gtk3/atk/atspi dev headers.
#
#   run-repro.sh [trials] [seconds-per-trial]
#
# Runs each trial twice (stock GTK, then with the guard) under
# MALLOC_PERTURB_=165 and prints the crash count for each.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
trials="${1:-10}"
secs="${2:-20}"
out="${OUT_DIR:-$(mktemp -d)}"

cflags="$(pkg-config --cflags --libs gtk+-3.0 atk)"
gcc -O1 -g -o "$out/repro_app" "$here/repro_app.c" "$here/../atk_key_listener_guard.c" $cflags
gcc -O1 -g -o "$out/atspi_flap" "$here/atspi_flap.c" $(pkg-config --cflags --libs atspi-2)

if [ -z "${DISPLAY:-}" ]; then
  Xvfb :77 -screen 0 1024x768x24 >/dev/null 2>&1 &
  xvfb=$!
  trap 'kill $xvfb 2>/dev/null' EXIT
  export DISPLAY=:77
  sleep 1
fi
unset NO_AT_BRIDGE

trial() { # $1 = guard 0/1 ; prints exit code of the app
  dbus-run-session -- bash -c '
    export GTK_A11Y=atspi
    WORKFORT_ATK_GUARD='"$1"' MALLOC_PERTURB_=165 "'"$out"'/repro_app" '"$secs"' &
    app=$!
    for _ in $(seq 50); do wid=$(xdotool search --name "^atk-repro$" 2>/dev/null | head -1); [ -n "$wid" ] && break; sleep 0.1; done
    xdotool windowfocus "$wid" 2>/dev/null
    ( while kill -0 $app 2>/dev/null; do xdotool key --delay 1 a b c d e f g h 2>/dev/null; done ) &
    ( while kill -0 $app 2>/dev/null; do "'"$out"'/atspi_flap" $(( RANDOM % 200 + 50 )) 2>/dev/null; done ) &
    wait $app; rc=$?
    echo "$rc"
  ' 2>/dev/null | tail -1
}

for guard in 0 1; do
  crashes=0
  for t in $(seq "$trials"); do
    rc="$(trial "$guard")"
    [ "$rc" = 0 ] || crashes=$((crashes + 1))
    echo "guard=$guard trial=$t exit=$rc"
  done
  echo "RESULT guard=$guard crashes=$crashes/$trials (${secs}s each)"
done
