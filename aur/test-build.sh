#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Build aur/PKGBUILD with makepkg in an Arch Linux container, install the
# package and check what it installs. Source is `git archive HEAD`, so commit
# changes before running.
#
# The build runs with mise shims (and a mise Go install) planted ahead of
# /usr/bin. The shims exit 99, so the build fails if the PKGBUILD lets any of
# them run.
#
# Optional host cache directory (created if missing):
#   AUR_PNPM_CACHE   pnpm content-addressable store
#
# Usage: aur/test-build.sh
set -euo pipefail

# Quay, not Docker Hub: Docker Hub pulls from CI runners are unreliable.
image="${AUR_TEST_IMAGE:-quay.io/archlinux/archlinux:base-devel}"

repo="$(git rev-parse --show-toplevel)"
cd "$repo"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git archive --format=tar.gz --prefix="Scope-0.0.0/" -o "$work/v0.0.0.tar.gz" HEAD

mkdir "$work/orig"
cp aur/PKGBUILD aur/workfort.install aur/srcinfo.sh "$work/orig/"
cp aur/PKGBUILD aur/workfort.install "$work/"
sed -i 's|^source=.*|source=("v${pkgver}.tar.gz")|' "$work/PKGBUILD"
sed -i "s|^sha256sums=.*|sha256sums=('SKIP')|" "$work/PKGBUILD"
grep -qx 'source=("v${pkgver}.tar.gz")' "$work/PKGBUILD"

mounts=(-v "$work:/src:ro")
if [ -n "${AUR_PNPM_CACHE:-}" ]; then
  mkdir -p "$AUR_PNPM_CACHE"
  pnpm_cache="$(realpath "$AUR_PNPM_CACHE")"
  mounts+=(-v "$pnpm_cache:/home/builder/.pnpm-store")
fi

cat > "$work/inner.sh" <<'INNER'
#!/usr/bin/env bash
set -euo pipefail

home=/home/builder
caches=()
for d in "$home/.pnpm-store"; do
  if mountpoint -q "$d"; then caches+=("$d"); fi
done

# Hand the mounted caches back to the host user so actions/cache can read them.
restore_caches() {
  local d
  for d in "${caches[@]}"; do
    chown -R "${HOST_UID}:${HOST_GID}" "$d" || true
    chmod -R u+rwX,go+rX "$d" || true
  done
}
trap restore_caches EXIT

step() { printf '\n==> %s\n' "$*"; }

step 'Updating the system'
pacman -Syu --noconfirm

step 'Creating the builder user'
useradd -m builder 2>/dev/null || useradd builder
mkdir -p "$home"
echo 'builder ALL=(root) NOPASSWD: /usr/bin/pacman' > /etc/sudoers.d/builder
chmod 0440 /etc/sudoers.d/builder
chown -R builder:builder "$home"
as_builder() { runuser -u builder -- env HOME="$home" "$@"; }

step 'Cross-checking aur/srcinfo.sh against makepkg --printsrcinfo'
install -d -o builder -g builder "$home/srcinfo"
install -o builder -g builder -m 0644 /src/orig/PKGBUILD /src/orig/workfort.install "$home/srcinfo/"
install -o builder -g builder -m 0755 /src/orig/srcinfo.sh "$home/srcinfo/"
(cd "$home/srcinfo" &&
  as_builder makepkg --printsrcinfo > /tmp/makepkg.SRCINFO &&
  as_builder ./srcinfo.sh PKGBUILD > /tmp/srcinfo.SRCINFO)
diff -u /tmp/makepkg.SRCINFO /tmp/srcinfo.SRCINFO
echo 'srcinfo.sh matches makepkg'

step 'Planting mise trap shims'
shims="$home/.local/share/mise/shims"
gobin="$home/.local/share/mise/installs/go/1.25.0/bin"
mkdir -p "$shims" "$gobin"
for f in "$shims"/{go,node,pnpm} "$gobin"/{go,gofmt}; do
  printf '#!/bin/sh\necho "aur/test-build.sh: mise trap %s was invoked; PKGBUILD must use /usr/bin tools" >&2\nexit 99\n' "$f" > "$f"
  chmod 0755 "$f"
done
chown -R builder:builder "$home/.local"

step 'Building with makepkg'
install -d -o builder -g builder "$home/build"
install -o builder -g builder -m 0644 /src/PKGBUILD /src/workfort.install /src/v0.0.0.tar.gz "$home/build/"
cd "$home/build"
as_builder \
  PATH="$shims:$gobin:$PATH" \
  GOROOT="$home/.local/share/mise/installs/go/1.25.0" \
  npm_config_store_dir="$home/.pnpm-store" \
  PKGEXT='.pkg.tar' \
  makepkg --syncdeps --noconfirm

step 'Installing the package'
shopt -s nullglob
pkgs=(workfort-[0-9]*.pkg.tar*)
shopt -u nullglob
if [ "${#pkgs[@]}" -ne 1 ]; then
  echo "expected one workfort package, found: ${pkgs[*]:-none}" >&2
  ls -la >&2
  exit 1
fi
# The image's pacman.conf skips some paths (docs, locales); install everything.
sed -i '/^NoExtract/d' /etc/pacman.conf
pacman -U --noconfirm "${pkgs[0]}"

step 'Verifying installed files'
fail=0
check() {
  if "$@"; then echo "ok: ${*: -1}"; else echo "MISSING: $*" >&2; fail=1; fi
}
for bin in /usr/bin/workfort /usr/bin/workfort-server \
  /usr/bin/workfort-sudo-approver /usr/bin/workfort-sudo-approve \
  /usr/bin/workfort-device; do
  check test -x "$bin"
  if ldd "$bin" | grep -F 'not found'; then
    echo "unresolved libraries in $bin" >&2
    fail=1
  fi
done
check test -f /usr/share/applications/workfort.desktop
check test -f /usr/lib/systemd/user/workfort.service
check grep -qx 'ExecStart=/usr/bin/workfort --background' /usr/lib/systemd/user/workfort.service
approver=/usr/lib/systemd/system/workfort-sudo-approver.service
check test -f "$approver"
check test -f /usr/share/doc/workfort/sudo-approver.example.toml
check test -f /usr/share/doc/workfort/sudo-approver.md
# Off, and without a configuration, until an admin sets it up.
check test ! -e /etc/workfort/sudo-approver.toml
check test ! -e /etc/systemd/system/multi-user.target.wants/workfort-sudo-approver.service
device=/usr/lib/systemd/system/workfort-device.service
check test -f "$device"
check test ! -e /etc/systemd/system/multi-user.target.wants/workfort-device.service
check test ! -e /var/lib/workfort-device
check grep -qF '>/usr/bin/workfort-device<' /usr/share/polkit-1/actions/app.workfort.device.policy
check test "$(/usr/bin/workfort-device --version)" = 'workfort-device v0.0.0'
if command -v systemd-analyze >/dev/null; then
  check systemd-analyze verify "$approver"
  check systemd-analyze verify "$device"
  # --user needs a runtime directory, which the container has none of.
  runtime="$(mktemp -d)"
  check env XDG_RUNTIME_DIR="$runtime" \
    systemd-analyze verify --user /usr/lib/systemd/user/workfort.service
fi
# Updated by pacman only, and with what WebKit's sandbox needs.
check test "$(/usr/bin/workfort -version)" = 'WorkFort v0.0.0 (updated by its package manager or store, with the shell)'
check test "$(/usr/bin/workfort-server --version)" = 'workfort-server v0.0.0'
check test -x /usr/bin/bwrap
check test -x /usr/bin/xdg-dbus-proxy
# With cgo: the sudo approval service must see the accounts of LDAP and SSSD.
for bin in /usr/bin/workfort-sudo-approver /usr/bin/workfort-sudo-approve; do
  if /usr/bin/go version -m "$bin" | grep -q $'\tCGO_ENABLED=1$' && ldd "$bin" | grep -q 'libc\.so'; then
    echo "ok: $bin uses the system's accounts"
  else
    echo "$bin was built without cgo" >&2
    fail=1
  fi
done
check test -f /usr/share/licenses/workfort/LICENSE.md
check test -s /usr/share/licenses/workfort/THIRD-PARTY-NOTICES.txt
for size in 32 64 128 256 512; do
  check test -f "/usr/share/icons/hicolor/${size}x${size}/apps/workfort.png"
done
if [ "$fail" -ne 0 ]; then
  echo 'aur/test-build.sh: installed package is incomplete' >&2
  exit 1
fi
echo 'aur/test-build.sh: OK'
INNER

# Default nofile limit of some Docker daemons makes fakeroot very slow.
docker run --rm \
  --ulimit nofile=1024:524288 \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "${mounts[@]}" \
  "$image" bash /src/inner.sh
