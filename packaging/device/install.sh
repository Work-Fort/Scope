#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Installs workfort-device to /usr/local (as root). DESTDIR is for packages and tests.
set -eu
cd "$(dirname "$0")"
to=${DESTDIR:-}
install -Dm755 workfort-device "$to/usr/local/bin/workfort-device"
install -Dm644 workfort-device.service "$to/usr/local/lib/systemd/system/workfort-device.service"
# Older versions of polkit don't look in /usr/local.
install -Dm644 app.workfort.device.policy "$to/usr/share/polkit-1/actions/app.workfort.device.policy"
install -Dm644 LICENSE.md "$to/usr/local/share/licenses/workfort-device/LICENSE.md"
install -Dm644 THIRD-PARTY-NOTICES.txt "$to/usr/local/share/licenses/workfort-device/THIRD-PARTY-NOTICES.txt"
if [ -z "$to" ] && [ -d /run/systemd/system ]; then
  systemctl daemon-reload
fi
