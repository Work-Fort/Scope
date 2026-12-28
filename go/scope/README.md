# Scope in Go

The shared Go core and the `scope-server` web backend. The Rust crates and the Tauri app still ship; this
module does not change them, and both open the same databases.

| Package | What it does |
|---|---|
| `cmd/scope-server` | the web server; same `config.yaml`, flags and environment as the Rust one |
| `internal/server` | the shell's files, `/api`, `/forts/{fort}/api`, `/ws/shell`, notification streams, metrics |
| `internal/proxy` | HTTP, upload, event-stream and WebSocket proxying to a fort's services |
| `internal/oidc`, `internal/account` | sign-in (OIDC with PKCE), and the apps' stored sign-in per fort |
| `internal/discovery`, `internal/notify` | Pylon's service list; notification streams and the bell |
| `internal/store`, `internal/config` | SQLite or Postgres storage; `config.yaml` |
| `internal/host`, `internal/loopback` | the apps' private backend, reachable by their own WebView only |
| `internal/blackbox`, `internal/testfort` | the contract, checked against the Go and the Rust server; a fort for tests |

Notifications, preferences, replay cursors and `/ws/shell` belong to one signed-in user of the fort. The web
server asks the sign-in service whose session a request has before it reads anything else: `401` without one, `503`
when it can't tell. Changes, `/ws/shell` and WebSockets to services must come from Scope's own origin (`403`): the request's `Host`, or
`public_origin` in `config.yaml` behind a proxy that changes it. A user's notification streams run while they have a
shell open, with the token of their own session only, and end with it. The apps' private host has one user, whom the
loopback listener let in.

The contract between the shell and an app is `docs/frontend/host-bridge.md`.

An app calls `host.Start`, then `Bootstrap` for every page it opens. It sends the `Boot` value once, as the
`X-Workfort-Boot` header of the first request to `Origin`, and gives `Token` to the main page only, for the
`X-Workfort-Loopback` header and the `workfort-token.<token>` WebSocket subprotocol. Never put either in a URL,
a log or a file.

Run the tests with `mise run test-go-scope`. They compare with the Rust server when `cargo build -p scope-server`
has built it, or `SCOPE_RUST_SERVER` names it.
