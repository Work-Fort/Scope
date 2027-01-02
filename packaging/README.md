# Packages of the Go programs

These are the packages that ship. `.github/workflows/go-packages.yml` builds them all for each pull request and, signed, for a release. Each task writes to `dist/go/`. `SCOPE_VERSION=v1.2.3` sets the version; without it, it is v0.0.0. `CHROME_EXTENSION_ID` is the browser extension that may start the desktop app ([device-bridge.md](../docs/desktop/device-bridge.md#how-chrome-reaches-the-app)). `WORKFORT_WEB_BUILT=1` uses the shell that is already in `web/shell/dist`.

| Task | On | Result | Updates itself |
| --- | --- | --- | --- |
| `build:go-linux` | Linux | `workfort-desktop-linux-<amd64\|arm64>.tar.xz` with an AppArmor profile | yes |
| `build:go-macos` | macOS | `workfort-desktop-macos-<arm64\|x64>.dmg`; signed and notarized with the `APPLE_*` variables, else signed ad hoc | yes |
| `build:go-windows` | any, with NSIS | `workfort-desktop-windows-x64-setup.exe`; the release workflow signs it ([how](../docs/desktop-macos-windows.md#3-code-signing-and-notarization)) | yes |
| `build:go-server` | any | `workfort-server-linux-<amd64\|arm64>`, and the web shell as `workfort-web-shell.tar.xz` and `web-shell/`; all but the archive are for `server/Dockerfile` too | no |
| `build:go-sudo-approver` | Linux | `workfort-sudo-approver` and `workfort-sudo-approve` ([docs](../docs/sudo-approver.md)), with cgo | no |
| `build:go-browser` | any | `scope-browser-linux-<amd64\|arm64>.tar.xz`, the agents' side of a shared browser, static; `test-go-browser-package` uses a shared tab with the one for this machine | no |
| `build:go-shell` | any | `scope-shell-linux-<amd64\|arm64>.tar.xz`, the agents' side of a shared shell, static | no |
| `build:go-device` | any | `workfort-device-linux-<amd64\|arm64>.tar.xz`, the service of a computer that a Fort manages ([docs](../docs/workfort-device.md)), static; the desktop app's tarball and the Arch package have it too | no |
| `build:go-android-play` | any, with the Android SDK | `workfort-play.aab` for Google Play | no |
| `aur/PKGBUILD` | Arch | the `workfort` package | no |

A release also publishes `server/Dockerfile` as `ghcr.io/work-fort/scope`, tagged with its version and `latest`, for amd64 and arm64 (`release-cli.yml`).

The built web shell also ships by itself, for a program that serves it from a folder and shouldn't need Node.js to build it:

- `workfort-web-shell.tar.xz`, attached to each release and listed in its `SHA256SUMS`, with `index.html` at the root of the archive.
- `/usr/share/workfort/web-shell` in the image: `COPY --from=ghcr.io/work-fort/scope:<tag> /usr/share/workfort/web-shell <folder>`. The server in the image
  doesn't read it; it has its own copy inside.

Every package has `THIRD-PARTY-NOTICES.txt`, the licenses of the Go modules and npm packages inside: next to the program or in
`share/licenses/workfort`, and in the shell (`/THIRD-PARTY-NOTICES.txt`), which is how the Android app and the server have it. A release also has it
as `workfort-third-party-notices.txt`. After a dependency changed, run `mise run check:third-party-notices --write` and commit the file; CI fails if it is
out of date. It doesn't cover the Android app's Java and Kotlin libraries.

"Updates itself" is the build tag `direct_download`. Without it the app doesn't look for releases; it only offers a restart after its program file was replaced. `check:go-channel` checks a built program.

The macOS app has no USB device bridge: no request for it, no setting and no tray entry. The tag `macos_device_bridge` builds it in, but its USB
part isn't written yet.

`GOFLAGS=-tags=appstore` isn't a package yet: the tag leaves WebKit's private selectors out of the macOS app and switches updates off.
