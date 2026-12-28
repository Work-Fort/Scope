# Go desktop host: native integrations

Flow item `wi_ce69eb4e` (slice 6 of 8), 2026-12-28. Builds on [the lockdown](./go-desktop-host-lockdown.md). `src-tauri/` and
`crates/` are unchanged, and the Tauri app still ships. Both apps use the same settings, data and keychain entries.

## How it fits together

`cmd/scope-desktop` starts every part and connects them. The parts don't know each other (`internal/boundaries`).

- **Main window:** its page may call the commands listed in [host-bridge.md](../frontend/host-bridge.md). Every service UI runs there,
  so no command approves, signs or returns a secret. `route` stops the program if one of the approval window's is added.
- **Approval window:** a second loopback server for each window, with its own host name, cookie, token and commands. It serves
  `sudo-approval.html` and the shell's scripts only, has no route to a fort, and its policy allows no inline script, no `eval`
  and no other host. The page can approve only the request that it shows, once.
- **Downloads:** the host asks the service for the signed link and reads the storage directly. No byte passes the loopback server.
- **Calls to Flow and Nexus** go out as the user (`host.Call`, `host.Dial`), only to services that Pylon lists.

## What was run, and where

| | Linux | macOS | Windows |
|---|---|---|---|
| Unit tests of the parts | pass, with `-race` | not run | not run |
| Compiles | yes | Go without cgo only. **The Objective-C window code and the tray adapter have never been compiled** | yes (`go vet`) |
| Real windows | pass, except as below | not run | not run |

- The real-window tests ran in a virtual display **with WebKit's sandbox off**, in a copy of the source: the build machine doesn't let it
  mount `/proc`. `TestSandbox` therefore needs CI. `TestPageCanWork` needs GStreamer plugins that the machine lacks.
- The real application started with the real shell and ended cleanly. The real approval page showed a request under its policy.
- **Never tried:** a real phone, Docker or Podman, the real root service, a fort, a notification server or a tray.
- `mise run test-go-desktop`, which CI runs on all three systems, now includes the parts.

## Differs from the Tauri app

- **macOS has no USB device bridge.** It needs IOKit; the status says that it isn't available.
- **macOS and Windows notifications** carry no click route, as in the Tauri app. On Windows they need the installer's Start menu entry.
  On macOS they come from the script runner and make no sound.
- **macOS:** the tray icon's left click opens the menu. Quitting is always answered "not yet" while WorkFort closes its database, so
  logging out may have to be repeated.
- **Taking back a phone** cuts its stream at once instead of waiting for Nexus. Turning the bridge off cuts first and saves then.
- **Approving** needs the request to be the one on display; Tauri doesn't check that.
- **A sudo request that came through Flow** gets one notification, but Flow's sound may play as well.
- **The approval window** always uses the dark scheme: it doesn't share the main window's storage.
- **Local WorkFort's containers** are compared by a fingerprint that must equal the Rust one. That was checked against
  JSON written by hand, not against the Rust program. If it differs, changing apps recreates the containers (their data stays).
- **Single instance:** the Tauri and the Go app don't see each other, so both can run at once.

- **Hardware keys** (`internal/hardwarekey`): a key that stops answering in any way while it signs counts as "outcome unknown", also
  if PC/SC says that there is no card or no service. The Rust app takes a few of these for "not asked" and would allow another try.
- **The macOS hardware-key windows** were never looked at. CI builds them and clicks through them.

## Not ported

- Service provider sign-in (`provider_signin.rs`).
- Reloading after a WebView crash, and the WebKitGTK workarounds (`atk_guard.rs`, `linux_video.rs`, `webkit_crash.rs`).
- Download progress in the Windows taskbar and the macOS Dock.
- Plain-HTTP storage: downloads take signed HTTPS links only.

## Before it ships

1. A green `Go desktop WebView host` job on all three systems.
2. By hand: a phone on Linux and Windows (large pull, unplug, turn off during a transfer), Local WorkFort on Docker and Podman,
   one approval against the real root service, a hardware key on each system (`docs/hardware-key.md`), and the tray and notifications on each system.
3. Compare a container's `dev.workfort.spec` label between the two apps.
4. Packaging: the shell's build is still given with `-web`, and there is no installer.

## Run it

```sh
(cd web/shell && pnpm build)
cd go/scope && go build -tags desktop ./cmd/scope-desktop
./scope-desktop -web ../../web/shell/dist -config-dir /tmp/wf/config -data-dir /tmp/wf/data
```

Without the two folders it uses those of the installed application.
