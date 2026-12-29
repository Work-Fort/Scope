#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Red/green repro of WorkFort latching onto the desktop's media controls
# (#scope#937): runs mpris_repro_app.c on a private session bus, first with
# stock WebKitGTK (red: org.mpris.MediaPlayer2.* names appear), then with the
# web process extension WorkFort Desktop ships (green: none ever appear, and
# the UI process still reaches the bus).
# Needs: gcc, webkit2gtk-4.1 + gtk3 dev headers, dbus-run-session, GStreamer
# with an audio sink and Ogg/Vorbis, and a display ($DISPLAY, Xvfb or broadwayd).
#
#   run-mpris-repro.sh
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${OUT_DIR:-$(mktemp -d)}"

if [ -z "${WORKFORT_REPRO_PRIVATE_BUS:-}" ]; then
  export WORKFORT_REPRO_PRIVATE_BUS=1
  exec dbus-run-session -- "$0" "$@"
fi

gcc -O1 -Wall -Wextra -o "$out/mpris_repro_app" "$here/mpris_repro_app.c" \
  $(pkg-config --cflags --libs webkit2gtk-4.1 gtk+-3.0) || exit 1
mkdir -p "$out/ext"
gcc -shared -fPIC -fvisibility=hidden -O2 -Wall -Wextra \
  -o "$out/ext/libworkfort_webkit_no_mpris.so" "$here/../../extension/webkit_no_mpris.c" || exit 1
gst-launch-1.0 -q audiotestsrc num-buffers=600 ! audioconvert ! vorbisenc ! oggmux \
  ! filesink location="$out/clip.ogg" || exit 1

pids=()
trap 'kill "${pids[@]}" 2>/dev/null' EXIT
if [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  if command -v Xvfb >/dev/null; then
    Xvfb :78 -screen 0 1024x768x24 >/dev/null 2>&1 & pids+=($!)
    export DISPLAY=:78
  else
    broadwayd :8 >/dev/null 2>&1 & pids+=($!)
    export GDK_BACKEND=broadway BROADWAY_DISPLAY=:8
  fi
  sleep 1
fi
export NO_AT_BRIDGE=1

run() { # $1 = label, rest = app args; prints the app's report
  echo "== $1"
  shift
  timeout 60 "$out/mpris_repro_app" "$out/clip.ogg" "$@" 2>/dev/null | grep -E '^(MPRIS|UI-BUS|PAGE|DONE)'
}

run "red: MediaSession on, stock WebKitGTK" | tee "$out/red-ms"
run "red: stock WebKitGTK" | tee "$out/red"
WORKFORT_REPRO_MEDIA_SESSION=1 run "green: MediaSession on, with extension" "$out/ext" | tee "$out/green-ms"
run "green: with extension" "$out/ext" | tee "$out/green"

status=0
grep -q '^MPRIS ' "$out/red" || { echo "red did not reproduce (no MPRIS name)"; status=1; }
for g in green green-ms; do
  if grep -q '^MPRIS ' "$out/$g"; then echo "FAIL $g: MPRIS name owned"; status=1; fi
  grep -q '^UI-BUS ok' "$out/$g" || { echo "FAIL $g: UI process lost the session bus"; status=1; }
  grep -q '^PAGE playing' "$out/$g" || { echo "FAIL $g: audio did not play"; status=1; }
  grep -q '^PAGE video-playing' "$out/$g" || { echo "FAIL $g: video did not play"; status=1; }
done
[ $status = 0 ] && echo "OK: red reproduces, green owns no MPRIS name"
exit $status
