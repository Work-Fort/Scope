#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Exports the test game twice (builds A and B) into .build/, which git ignores.
# Usage: REDOT=/path/to/redot-26.3-stable build.sh
# The 26.3.stable web_nothreads_release.zip template must be installed for that editor.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${REDOT:?set REDOT to the Redot 26.3 stable editor}"
"$REDOT" --version | grep -q '^26\.3\.stable' || { echo "need Redot 26.3 stable" >&2; exit 1; }
for build in A B; do
  src=$here/.build/src-$build out=$here/.build/$build
  rm -rf "$src" "$out"
  mkdir -p "$out"
  cp -r "$here/game" "$src"
  step=1; [ "$build" = B ] && step=10
  printf 'const BUILD := "%s"\nconst STEP := %d\n' "$build" "$step" >"$src/version.gd"
  "$REDOT" --headless --path "$src" --export-release Web "$out/index.html"
  test -s "$out/index.wasm" && test -s "$out/index.pck"
done
