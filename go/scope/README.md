# Scope in Go

The shared Go core and the `scope-server` web backend. The Rust crates and the Tauri app still ship; this
module does not change them, and both open the same databases.

| Package | What it does |
|---|---|
| `cmd/scope-server` | the web server; same `config.yaml`, flags and environment as the Rust one |
| `cmd/scope-android` | the library of the Android app in [`android/`](../../android/README.md): `internal/native` over JNI |
| `cmd/scope-desktop` | the desktop application, not shipping yet; needs `-tags desktop` |
| `internal/webview`, `internal/clock` | windows of the system's WebView, locked to one loopback server each; the system's clock format and time zone |
| `internal/desktop` | tray, preferences, the window's place, single instance, log; `toast`: notifications; `update`: new releases and a replaced program; `tauri`: one instance together with the Tauri app |
| `internal/sudoapproval` | agents' `sudo` requests: the client of the root service's socket, and what the approval window may do |
| `internal/hardwarekey` | approving, signing and unlocking with a hardware key ([`docs/hardware-key.md`](../../docs/hardware-key.md)): rules and protocols; `device`: the systems' ways to a key; `screen`: native screens |
| `internal/local` | Local WorkFort: setup, start, stop, updates, keepers; `stack`: container engine, manifest, secrets; `apps`: App Store installs, games, tools |
| `internal/devicebridge` | phones on USB for the fort's Nexus, and their loans |
| `internal/providersignin` | signs an agent account in to ChatGPT for Hive ([`docs/frontend/provider-sign-in.md`](../../docs/frontend/provider-sign-in.md)) |
| `internal/webdist` | the built shell inside the programs, with the tag `embed_web` |
| `internal/downloads` | files saved straight from the storage |
| `internal/native` | where the desktop and mobile apps come in; like `cmd/`, it chooses the providers behind the ports |
| `internal/domain` | Scope's own types and the storage port; standard library only |
| `internal/server` | the shell's files, `/api`, `/forts/{fort}/api`, `/ws/shell`, notification streams, metrics |
| `internal/proxy` | HTTP, upload, event-stream and WebSocket proxying to a fort's services |
| `internal/oidc`, `internal/account` | sign-in (OIDC with PKCE), and the apps' stored sign-in per fort |
| `internal/passport` | the web server's check of session cookies at the fort's sign-in service |
| `internal/discovery`, `internal/notify` | Pylon's service list; notification streams and the bell |
| `internal/wire` | the shared Proto messages, mapped onto `internal/domain`; nothing else imports Proto |
| `internal/netx`, `internal/httpx` | clients for the adapters; answering callers, for the server and the proxy |
| `internal/store`, `internal/config` | SQLite or Postgres storage; `config.yaml` |
| `internal/host`, `internal/loopback` | the apps' private backend, reachable by their own WebView only |
| `internal/blackbox`, `internal/testfort` | the contract, checked against the Go and the Rust server; a fort for tests |

Notifications, preferences, replay cursors and `/ws/shell` belong to one signed-in user of the fort. The web
server asks the sign-in service whose session a request has before it reads anything else: `401` without one, `503`
when it can't tell. Changes, `/ws/shell` and WebSockets to services must come from Scope's own origin (`403`): the request's `Host`, or
`public_origin` in `config.yaml` behind a proxy that changes it. A user's notification streams run while they have a
shell open, with the token of their own session only, and end with it. The apps' private host has one user, whom the
loopback listener let in.

`server`, `account` and `host` reach the outside through ports only: `domain.Store`, `internal/server/ports.go` and
`account.IdentityProvider`. `cmd/scope-server` and `internal/native` put the adapters (`store`, `oidc`, `passport`,
`discovery`, `proxy`, `notify`) behind them. The desktop's parts get what they need as options from `cmd/scope-desktop`, and
none imports another. `TestNothingGoesAroundThePorts` in `internal/boundaries` fails on an
import that goes around a port; a new adapter or entry point has to be named there.

Packages of these programs: [`packaging/`](../../packaging/README.md). What is left before they ship: `docs/plans/go-ga-parity-checklist.md`.

| Build tag | Meaning |
|---|---|
| `desktop` | the window code of `cmd/scope-desktop` |
| `embed_web` | the shell is inside; run `mise run build:go-web` first |
| `direct_download` | the desktop app looks for releases itself; never for a package manager or a store |
| `appstore` | macOS: no private WebKit selectors, no updates |

The contract between the shell and an app is `docs/frontend/host-bridge.md`.

An app calls `native.Start`, then `Bootstrap` for every page it opens. It sends the `Boot` value once, as the
`X-Workfort-Boot` header of the first request to `Origin`, and gives `Token` to the main page only, for the
`X-Workfort-Loopback` header and the `workfort-token.<token>` WebSocket subprotocol. Never put either in a URL,
a log or a file.

`mise run test-go-parity` compares container fingerprints and the database's upgrade with the Rust code.

Run the tests with `mise run test-go-scope`. They compare with the Rust server when `cargo build -p scope-server`
has built it, or `SCOPE_RUST_SERVER` names it.

`mise run test-go-desktop` checks the isolation of the desktop windows, in real ones, and the desktop's parts. On Linux it needs WebKitGTK 4.1,
`bwrap`, `xdg-dbus-proxy`, GStreamer's "good" plugins and Xvfb, and a system that lets a user make namespaces: WebKit's
sandbox is always on. See `docs/plans/go-desktop-host-lockdown.md`.

## Sudo approver (Linux)

`cmd/workfort-sudo-approver` (the root service) and `cmd/workfort-sudo-approve` (its wrapper)
are the Go port of `crates/sudo-approver`, in `internal/sudoapprover`. The Rust programs are
still the ones that ship. Both speak the same socket protocol and read the same config, job
files and state folder, so either can take the other's place. Build them with cgo: without it
they can't see accounts from LDAP or SSSD, and refuse to look any up.

- `mise run test-go-sudo-approver-interop` tests each service, wrapper and desktop client
  with those of the other language.
- `mise run test-go-sudo-approver-root` runs `crates/sudo-approver/tests/root.sh` on the Go
  programs, alone and mixed with the Rust ones. It adds accounts and sudo rules: only for
  throwaway machines, as in CI.
