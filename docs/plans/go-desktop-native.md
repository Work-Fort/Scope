# Go desktop host: native integrations

Flow item `wi_ce69eb4e` (slice 6 of 8), 2026-12-28. Builds on [the lockdown](./go-desktop-host-lockdown.md). `src-tauri/` and
`crates/` are unchanged, and the Tauri app still ships. Both apps use the same settings, data and keychain entries.

**Later work** (slice 8, [checklist](./go-ga-parity-checklist.md)) closed several gaps below: provider sign-in, the WebKitGTK workarounds,
reloading after a crash on Linux, one instance together with the Tauri app, fingerprints compared with the Rust program, and packages
with the shell inside.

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
- **Local WorkFort's containers** are compared by a fingerprint that must equal the Rust one. `mise run test-go-parity`
  checks it against the Rust program. If it differs, changing apps recreates the containers (their data stays).
- **Single instance:** the Go app takes the Tauri app's place too (`internal/desktop/tauri`), unless it uses other folders.

- **Hardware keys** (`internal/hardwarekey`): a key that stops answering in any way while it signs counts as "outcome unknown", also
  if PC/SC says that there is no card or no service. The Rust app takes a few of these for "not asked" and would allow another try.
- **The macOS hardware-key windows** were never looked at. CI builds them and clicks through them.

## Not ported

- Reloading after a WebView crash on macOS and Windows.
- Download progress in the Windows taskbar and the macOS Dock.
- Plain-HTTP storage: downloads take signed HTTPS links only.

## Before it ships

See [the checklist](./go-ga-parity-checklist.md).

## Run it

```sh
(cd web/shell && pnpm build)
cd go/scope && go build -tags desktop ./cmd/scope-desktop
./scope-desktop -web ../../web/shell/dist -config-dir /tmp/wf/config -data-dir /tmp/wf/data
```

Without `-web` it uses the shell inside the program, which needs `mise run build:go-web` and `-tags desktop,embed_web`.
Without the two folders it uses those of the installed application.
