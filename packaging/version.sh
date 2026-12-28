# SPDX-License-Identifier: Apache-2.0
# Sourced by the build tasks of the Go programs: sets version (1.2.3) and out.
version=${SCOPE_VERSION:-v0.0.0}
version=${version#v}
if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "SCOPE_VERSION must be vX.Y.Z; got '$version'." >&2
  exit 1
fi
out=$PWD/dist/go
mkdir -p "$out"
