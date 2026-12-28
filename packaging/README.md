# Packages of the Go programs

Candidates only: the Rust/Tauri packages still ship ([checklist](../docs/plans/go-ga-parity-checklist.md)). Each task writes to `dist/go/`. `SCOPE_VERSION=v1.2.3` sets the version; without it, it is v0.0.0. `WORKFORT_WEB_BUILT=1` uses the shell that is already in `web/shell/dist`.

| Task | On | Result | Updates itself |
| --- | --- | --- | --- |
| `build:go-linux` | Linux | `workfort-desktop-linux-<amd64\|arm64>.tar.xz` with an AppArmor profile | yes |
| `build:go-macos` | macOS | `workfort-desktop-macos-<arm64\|x64>.dmg`, not notarized | yes |
| `build:go-windows` | any, with NSIS | `workfort-desktop-windows-x64-setup.exe`, not signed | yes |
| `build:go-server` | any | `workfort-server-linux-<amd64\|arm64>`, for `server/Dockerfile` too | no |
| `build:go-android-play` | any, with the Android SDK | `workfort-play.aab` that replaces the shipping app | no |
| `aur/go/PKGBUILD` | Arch | the `workfort` package | no |

"Updates itself" is the build tag `direct_download`. Without it the app doesn't look for releases; it only offers a restart after its program file was replaced. `check:go-channel` checks a built program.

`GOFLAGS=-tags=appstore` isn't a package yet: the tag leaves WebKit's private selectors out of the macOS app and switches updates off.
