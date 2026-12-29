#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Repro of the WebKitGTK web process abort on AT-SPI caret events
# (docs/desktop/linux-webkit-caret-crash.md): runs webkit_caret_repro_app.c on
# a private session bus, once with an AT-SPI listener and once without, with
# the crash report extension WorkFort Desktop ships. About 20 seconds.
# Needs: gcc, webkit2gtk-4.1 + gtk3 + atspi-2 dev headers, dbus-run-session,
# at-spi2-core, and Xvfb.
#
#   run-webkit-caret-repro.sh
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${OUT_DIR:-$(mktemp -d)}"
mkdir -p "$out/ext"

# shellcheck disable=SC2046
gcc -O1 -Wall -Wextra -o "$out/app" "$here/webkit_caret_repro_app.c" \
  $(pkg-config --cflags --libs webkit2gtk-4.1 gtk+-3.0) || exit 1
# shellcheck disable=SC2046
gcc -O1 -Wall -Wextra -o "$out/listener" "$here/atspi_caret_listener.c" \
  $(pkg-config --cflags --libs atspi-2 gobject-2.0) || exit 1
gcc -shared -fPIC -fvisibility=hidden -O2 -Wall -Wextra \
  -o "$out/ext/libworkfort_webkit_crash_report.so" "$here/../../extension/webkit_crash_report.c" || exit 1

unset NO_AT_BRIDGE
export WORKFORT_WEB_STDERR=inherit OUT="$out"

run() { # $1 = display number, $2 = label, $3 = listen 0/1
  # Own X server, session bus and runtime directory (the accessibility bus
  # puts its socket there).
  mkdir -p -m 700 "$out/runtime-$2"
  Xvfb ":$1" -screen 0 1024x768x24 >/dev/null 2>&1 &
  local xvfb=$!
  sleep 1
  # shellcheck disable=SC2016
  XDG_RUNTIME_DIR="$out/runtime-$2" DISPLAY=":$1" LABEL="$2" LISTEN="$3" dbus-run-session ${DBUS_CONFIG:+--config-file="$DBUS_CONFIG"} -- bash -c '
    if [ "$LISTEN" = 1 ]; then
      "$OUT/listener" >"$OUT/$LABEL.events" 2>&1 & listener=$!
      for _ in $(seq 50); do grep -q ^ready "$OUT/$LABEL.events" && break; sleep 0.1; done
    fi
    timeout 60 "$OUT/app" "$OUT/ext" >"$OUT/$LABEL" 2>"$OUT/$LABEL.err"
    [ -z "${listener:-}" ] || kill "$listener" 2>/dev/null
  ' 2>/dev/null
  kill "$xvfb" 2>/dev/null
}

run 95 with-listener 1 & run 96 no-listener 0 & wait

for label in with-listener no-listener; do
  echo "== $label"
  grep -E '^(CRASH|TIMEOUT|ok) ' "$out/$label"
done
# select-hidden-star selects one character and never crashes: without its
# events the run says nothing about the bug.
grep -q '^object:text-selection-changed' "$out/with-listener.events" \
  || { echo "INVALID: the listener got no selection events"; exit 2; }
echo "== first web process stack"
grep -m1 -A12 'web process aborted' "$out/with-listener.err"
if grep -q '^CRASH' "$out/with-listener"; then
  echo "RESULT: this WebKitGTK ($(pkg-config --modversion webkit2gtk-4.1)) has the bug"
else
  echo "RESULT: no crash with this WebKitGTK ($(pkg-config --modversion webkit2gtk-4.1))"
fi
