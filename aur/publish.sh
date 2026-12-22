#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Commit and push the generated package files to a clone of the AUR repo,
# unless AUR already has a newer version (an older release run was rerun).
#
# Usage: aur/publish.sh <version> <path/to/aur-clone>
set -euo pipefail

version="${1:?usage: publish.sh <version> <aur-clone>}"
clone="${2:?usage: publish.sh <version> <aur-clone>}"
src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -f "$clone/PKGBUILD" ]; then
  # Read the line instead of sourcing the file: it comes from outside this repo.
  current="$(sed -n 's/^pkgver=//p' "$clone/PKGBUILD" | tr -d "\"'[:space:]")"
  if [ -z "$current" ]; then
    echo "aur publish: no pkgver in the AUR PKGBUILD; refusing to push" >&2
    exit 1
  fi
  newest="$(printf '%s\n' "$current" "$version" | sort -V | tail -n1)"
  if [ "$current" != "$version" ] && [ "$newest" = "$current" ]; then
    echo "AUR already has v${current}, newer than v${version}; skipping publish."
    exit 0
  fi
fi

cp "$src/PKGBUILD" "$src/.SRCINFO" "$src/workfort.install" "$clone/"
cd "$clone"
git add PKGBUILD .SRCINFO workfort.install
if git diff --cached --quiet; then
  echo "AUR package is already up to date at v${version}."
  exit 0
fi
git commit -m "Update to v${version}"
git push
