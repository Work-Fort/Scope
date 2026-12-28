# Go apps: checklist before they replace Rust and Tauri

Flow item `wi_2cc2e5df` (slice 8 of 8), started 2026-12-28. **The Rust and Tauri apps still ship.** `src-tauri/` and `crates/` stay
until all four platforms are signed off in #workfort-architecture. `crates/sudo-approver` stays after that too: it is the root
service of both apps. The host API of `web/shell` ([host-bridge.md](../frontend/host-bridge.md)) stays version 1 until then.

"CI" below names a job of `ci.yml`, or of `go-packages.yml`, which `ci.yml` and each release run. A box is ticked only for something
that was seen to pass, with the place where it did.

## 1. Proven by automated checks

"Here" is the Linux build machine of this work: no Docker, no AppArmor, no session bus, and WebKit's sandbox can't start there.

| What | Check | Passed here | CI job |
|---|---|---|---|
| `dev.workfort.spec`: Go's container fingerprints equal Rust's, byte for byte | `test-go-parity`: Rust writes `rust-specs.json`, both sides must match it | yes | `parity` |
| Sign-ins, notifications, preferences and cursors survive Tauri → Go → Tauri | `test-go-parity`: a database that Rust made is upgraded and changed by Go, then read by Rust | yes | `parity` |
| WebKit's sandbox on a stock Ubuntu 24.04, with `kernel.apparmor_restrict_unprivileged_userns=1` | `test-go-linux-package`: fails without our AppArmor profile, works with it; also the installed app's own page process | no: needs Ubuntu | `linux` |
| Linux tarball, contents and version | `build:go-linux`, `check:go-channel` | yes, amd64 | `linux` |
| Arch package with the Go programs | `AUR_PKGBUILD=aur/go/PKGBUILD aur/test-build.sh` | no: needs Docker. Its `.SRCINFO` was made | `aur` |
| macOS disk images, arm64 and x64 | `build:go-macos` | no: needs macOS | `macos` |
| No private WebKit selector in an App Store build | `check:go-appstore` | no: needs macOS | `macos` |
| Windows installer | `build:go-windows` | built, not run | `windows`: installs, starts, updates while running, uninstalls |
| Android App Bundle that replaces the shipping app: ID, version, permissions, backup rules, R8 mapping, 16 KB pages | `build:go-android-play` with `check:android-bundle` | yes, with a test key | `android` |
| Web server, static, with the shell inside | `build:go-server` | yes: amd64 answers with the shell; arm64 built | `server`, also as a container |
| Who updates the app | `check:go-channel`, `check:go-updaters` | yes | `linux`, `aur`, `macos`, `windows` |
| ChatGPT sign-in: PKCE, ID token, encryption, cancelling, no secret in a log, page or answer | `internal/providersignin` against stand-ins for OpenAI and Hive | yes, with `-race` | `go-scope` |
| WebKitGTK workarounds; a crashed page comes back | `internal/webview` | yes, with WebKit's sandbox off in a copy of the code. Not here: `TestSandbox`, and `TestPageCanWork`, which needs GStreamer's `autoaudiosink` (it fails on `master` here too) | `go-desktop` |
| One instance at a time with the Tauri app | `internal/desktop/tauri` plays both sides | no: skipped without a session bus | `go-desktop` |
| No package goes around the ports | `internal/boundaries` | yes | `go-scope` |

Every CI job must be green on the commit that is signed off. **None of the new jobs had run when this was written.**

### Who updates the app

Only a build with the tag `direct_download` looks for releases and offers a download. The others show no new version, and offer a
restart when their program file was replaced on disk.

| Package | Looks for releases |
|---|---|
| Linux tarball, macOS disk image, Windows installer | yes |
| Arch package | no: pacman does it |
| Google Play, server program, container | the code isn't in the program |
| App Store (`appstore`, no package yet) | no, even together with `direct_download` |

## 2. To check by hand, on real systems

Hardware is used through Nexus jobs only. Use the `go-candidate-*` artifacts of one CI run, and write its commit here: `________`.

### Every desktop system

- [ ] Install over the released Tauri app. The sign-in, forts, notifications and window place are still there.
- [ ] Go back to the Tauri app: the same.
- [ ] Start the Tauri app while the Go app runs, and the other way round. The second start shows the first one's window.
- [ ] Tray: icon, menu, unread count, close to the tray, quit.
- [ ] Notifications: shown, right sound, click opens the message.
- [ ] Sign in to a real fort. Sign an agent account in to ChatGPT, for the first time and again.
- [ ] Download a large file; cancel one; retry one.
- [ ] Restart from the notice after the program file was replaced.

### Linux

- [ ] Arch: upgrade from the released `workfort` package, then the list above. `systemctl --user` service in the background.
- [ ] Ubuntu 24.04 with a desktop: `install.sh`, then video and audio in Chat.
- [ ] Hyprland or another tiling window manager, and GNOME.
- [ ] A real screen reader, for the ATK workaround.
- [ ] Live `sudo` request against the real root service: approve one, deny one, let one run out.
- [ ] Local WorkFort on Docker and on rootless Podman: take over an installation of the Tauri app. **No container may be recreated.**

### macOS

- [ ] macOS 12 (the oldest that Go 1.26 supports) and the current one; Apple Silicon and Intel.
- [ ] First start from the disk image. It is signed ad hoc, so macOS warns until it is signed and notarized.
- [ ] The page loads from `http://127.0.0.1` in the installed app. App Transport Security applies there, but not in the tests.
- [ ] The hardware-key windows, which nobody has looked at.
- [ ] Logging out of macOS while the app runs.

### Windows

- [ ] Windows 10 and 11, with and without WebView2.
- [ ] Update a Tauri installation made by the `-setup.exe`.
- [ ] A Tauri installation made by the `.msi`: see the open decision below.
- [ ] Notifications carry WorkFort's name and icon.

### Hardware

- [ ] YubiKey: approve, sign and unlock on Linux, macOS and Windows; pull it out during a signature.
- [ ] Pixel 5 on USB with Linux and Windows: large pull, unplug, turn the bridge off during a transfer.

### Android (Pixel 5)

What already passed on the phone: [go-android-parity-report.md](./go-android-parity-report.md). That was the preview app, not this bundle.

- [ ] Update the shipping app from Google Play's internal track to this bundle. The sign-in, settings and notification channels stay.
- [ ] A real account through a Custom Tab, and a real `sudo` request.
- [ ] A 32-bit phone or emulator, and a Chromebook or x86_64 emulator with 16 KB pages.

### Server

- [ ] The container with a real fort behind a proxy: sign-in, notifications, uploads, WebSockets.

## 3. Known differences

| Difference | What it means |
|---|---|
| **Shell settings aren't carried over on the desktop** | The Tauri app keeps theme, sounds, clock format and the like in its WebView's storage, which the Go app can't read. They start at the defaults |
| **No USB device bridge on macOS** | `devicebridge/usb_other.go` answers `ErrUnsupported`, and the status says that it isn't available. It needs IOKit through cgo |
| No `.msi` for Windows | Only the per-user `-setup.exe` |
| Nothing is signed or notarized | The signing steps of `release-cli.yml` don't cover the Go packages yet |
| The tester APK isn't ported | `WORKFORT_VARIANT` exists for the Tauri app only |
| A crashed page comes back by itself on Linux only | On macOS and Windows WorkFort has to be started again |
| No download progress in the Windows taskbar and the macOS Dock | It shows in the app |
| Smaller ones | [go-desktop-native.md](./go-desktop-native.md#differs-from-the-tauri-app) |

## 4. To decide before the change

1. Are the lost shell settings and the missing macOS device bridge acceptable, or do they block that platform?
2. What happens to `.msi` installations? The Go installer doesn't find or remove them.
3. Does the Linux tarball ship? There is no Tauri one, so it would be new. An AppImage isn't built: AppArmor profiles go by
   path, so an AppImage that lies anywhere can't start WebKit's sandbox on Ubuntu.

## 5. The change itself, after the sign-off

1. Sign the macOS and Windows packages in `release-cli.yml`.
2. Copy `aur/go/PKGBUILD` over `aur/PKGBUILD`, and point `android-play-publish.yml` to `build:go-android-play`.
3. Attach the Go packages to the release **in place of** the Tauri ones, never beside them: installed apps offer the first
   asset that fits, so candidates would reach every user. Until then they stay artifacts of the CI run.
4. Move the Kotlin files that `android/` copies out of `src-tauri/gen/android`.
5. Keep the last Tauri release installable for going back. Remove `src-tauri/` and the unused crates in a later change, but not
   `crates/sudo-approver`. The branches `feat/wails-prototype` and `feat/wails-android-loopback` go then too, not before.
