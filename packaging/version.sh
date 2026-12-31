# SPDX-License-Identifier: Apache-2.0
# Sourced by the build tasks of the Go programs: sets version (1.2.3), out, and
# extension_flag: a linker flag for the desktop app, empty without CHROME_EXTENSION_ID.
version=${SCOPE_VERSION:-v0.0.0}
version=${version#v}
if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "SCOPE_VERSION must be vX.Y.Z; got '$version'." >&2
  exit 1
fi
extension_flag=
if [ -n "${CHROME_EXTENSION_ID:-}" ]; then
  if ! [[ $CHROME_EXTENSION_ID =~ ^[a-p]{32}$ ]]; then
    echo "CHROME_EXTENSION_ID must be 32 letters from a to p; got '$CHROME_EXTENSION_ID'." >&2
    exit 1
  fi
  extension_flag="-X main.extensionID=$CHROME_EXTENSION_ID"
fi
out=$PWD/dist/go
mkdir -p "$out"
