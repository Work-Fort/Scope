#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Print .SRCINFO for a PKGBUILD without makepkg (no Arch container needed).
# Mirrors `makepkg --printsrcinfo` (pacman libmakepkg/srcinfo.sh) for
# single-package PKGBUILDs whose attributes are set at top level.
#
# Usage: aur/srcinfo.sh [path/to/PKGBUILD] > .SRCINFO
set -euo pipefail

pkgbuild="${1:-PKGBUILD}"
if [ ! -f "$pkgbuild" ]; then
  echo "srcinfo: no such PKGBUILD: $pkgbuild" >&2
  exit 1
fi

# Source in a subshell so the PKGBUILD cannot touch this shell's state.
(
  set +u
  # shellcheck disable=SC1090
  source "$pkgbuild"
  set -u

  # Copy first: ${#scalar[@]} is "unbound" under set -u in bash 5.3.
  pkgnames=("${pkgname[@]}")
  if [ "${#pkgnames[@]}" -ne 1 ]; then
    echo "srcinfo: split packages are not supported (pkgname has ${#pkgnames[@]} entries)" >&2
    exit 1
  fi
  for v in pkgname pkgver pkgrel; do
    if [ -z "${!v:-}" ]; then
      echo "srcinfo: PKGBUILD does not set $v" >&2
      exit 1
    fi
  done

  known_hash_algos=(ck md5 sha1 sha224 sha256 sha384 sha512 b2)
  singlevalued=(pkgdesc pkgver pkgrel epoch url install changelog)
  multivalued=(arch groups license checkdepends makedepends
               depends optdepends provides conflicts replaces
               noextract options backup
               source validpgpkeys "${known_hash_algos[@]/%/sums}")
  multivalued_arch=(source provides conflicts depends replaces
                    optdepends makedepends checkdepends
                    "${known_hash_algos[@]/%/sums}")

  shopt -s extglob
  write_attr() {
    local name=$1 values=("${@:2}")
    [ "${#values[@]}" -gt 0 ] || return 0
    # Normalise whitespace like makepkg: collapse runs, trim ends.
    values=("${values[@]//+([[:space:]])/ }")
    values=("${values[@]#[[:space:]]}")
    values=("${values[@]%[[:space:]]}")
    local v
    for v in "${values[@]}"; do
      printf '\t%s = %s\n' "$name" "$v"
    done
  }
  write_var() {
    local name=$1
    [[ -v $name ]] || return 0
    local -n ref="$name"
    local values=("${ref[@]}")
    write_attr "$name" "${values[@]}"
  }

  printf 'pkgbase = %s\n' "${pkgbase:-$pkgname}"
  for attr in "${singlevalued[@]}" "${multivalued[@]}"; do
    write_var "$attr"
  done
  arches=("${arch[@]}")
  for a in "${arches[@]}"; do
    [ "$a" = any ] && continue
    for attr in "${multivalued_arch[@]}"; do
      write_var "${attr}_${a}"
    done
  done
  printf '\npkgname = %s\n' "$pkgname"
)
