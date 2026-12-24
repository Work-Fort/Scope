#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Runs in the container of the Dockerfile next to it.
set -euo pipefail

# The build writes into the source tree, so it gets a copy.
tar -C /src --exclude=./target --exclude=./.git --exclude=node_modules -cf - . | tar -xf -
# `tauri::generate_context!` embeds web/shell/dist, which these tests don't use.
if [ ! -e web/shell/dist/index.html ]; then
  mkdir -p web/shell/dist
  echo '<!doctype html>' > web/shell/dist/index.html
fi

cargo test --locked -p workfort --lib -- \
  --ignored --nocapture --test-threads=1 local::bootstrap::rehearsal
