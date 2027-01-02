#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Installs WorkFort to /usr/local (as root). DESTDIR is for packages and tests.
set -eu
cd "$(dirname "$0")"
to=${DESTDIR:-}/usr/local
install -Dm755 bin/workfort "$to/bin/workfort"
install -Dm644 share/applications/workfort.desktop "$to/share/applications/workfort.desktop"
install -Dm644 lib/systemd/user/workfort.service "$to/lib/systemd/user/workfort.service"
# Off until somebody enrolls this computer in a Fort.
install -Dm755 bin/workfort-device "$to/bin/workfort-device"
install -Dm644 lib/systemd/system/workfort-device.service "$to/lib/systemd/system/workfort-device.service"
# Older versions of polkit don't look in /usr/local.
install -Dm644 polkit/app.workfort.device.policy "${DESTDIR:-}/usr/share/polkit-1/actions/app.workfort.device.policy"
for icon in share/icons/hicolor/*/apps/workfort.png; do
  install -Dm644 "$icon" "$to/$icon"
done
install -Dm644 LICENSE.md "$to/share/licenses/workfort/LICENSE.md"
install -Dm644 THIRD-PARTY-NOTICES.txt "$to/share/licenses/workfort/THIRD-PARTY-NOTICES.txt"
if [ -z "${DESTDIR:-}" ] && [ -d /run/systemd/system ]; then
  systemctl daemon-reload
fi
if [ -d "${DESTDIR:-}/etc/apparmor.d" ]; then
  install -m644 apparmor/workfort "${DESTDIR:-}/etc/apparmor.d/workfort"
  # An AppArmor before 4.0 doesn't know the rule, and has no such restriction.
  if [ -z "${DESTDIR:-}" ] && ! apparmor_parser -r /etc/apparmor.d/workfort; then
    rm /etc/apparmor.d/workfort
    echo "AppArmor didn't take the profile, so it was left out." >&2
  fi
fi
