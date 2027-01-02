# Scope in Go

The shared Go core of the desktop app, the Android app and the web server. It opens the databases that the Tauri app and the
Rust server before it made.

| Package | What it does |
|---|---|
| `cmd/scope-server` | the web server; same `config.yaml`, flags and environment as the Rust one before it |
| `cmd/scope-android` | the library of the Android app in [`android/`](../../android/README.md): `internal/native` over JNI |
| `cmd/scope-desktop` | the desktop application; needs `-tags desktop` |
| `cmd/scope-browser` | the agent's side of `internal/browserbridge`, in its VM or job: one typed action per run, JSON out; `scope-browser --help` |
| `cmd/scope-shell` | the agent's side of `internal/shellbridge`, in its VM or job: one command per run; `scope-shell --help` |
| `internal/webview`, `internal/clock` | windows of the system's WebView, locked to one loopback server each; the system's clock format and time zone |
| `internal/desktop` | tray, preferences, the window's place, single instance and its private channels, log; `toast`: notifications; `update`: new releases and a replaced program |
| `internal/sudoapproval` | agents' `sudo` requests: the client of the root service's socket, and what the approval window may do |
| `internal/hardwarekey` | approving, signing and unlocking with a hardware key ([`docs/hardware-key.md`](../../docs/hardware-key.md)): rules and protocols; `device`: the systems' ways to a key; `screen`: native screens |
| `internal/local` | Local WorkFort: setup, start, stop, updates, keepers; `stack`: container engine, manifest, secrets; `apps`: App Store installs, games, tools |
| `internal/browserbridge` | an isolated Chrome for agents, in typed steps that the owner allows, over `workfort.scope.v1` |
| `internal/devicebridge` | phones on USB, serial ports, browsers and shells for the fort's Nexus, and their loans |
| `internal/serialbridge` | serial ports: finding and opening them, and RFC 2217 over any byte stream |
| `internal/shellbridge` | agents' commands in this computer's shells over `workfort.scope.v1`: managed jobs, and the account that they run as, with the helper of the separate one |
| `internal/nativemessaging` | the desktop app's side of the Chrome co-pilot ([`PROTOCOL.md`](../../extensions/chrome/PROTOCOL.md)): frames, messages, shares and sessions, the relay in the process that the browser starts, and the host manifest for the browsers |
| `internal/providersignin` | signs an agent account in to ChatGPT for Hive ([`docs/frontend/provider-sign-in.md`](../../docs/frontend/provider-sign-in.md)) |
| `internal/presence` | tells the user's forts which version of the app runs here ([below](#which-version-runs-where)) |
| `internal/webdist` | the built shell inside the programs, with the tag `embed_web` |
| `internal/downloads` | files saved straight from the storage |
| `internal/native` | where the desktop and mobile apps come in; like `cmd/`, it chooses the providers behind the ports |
| `pkg/embed` | the web server as a module of another Go program, for one fort; `cmd/scope-server` runs it too |
| `internal/domain` | Scope's own types and the storage port; standard library only |
| `internal/server` | the shell's files, `/api`, `/forts/{fort}/api`, `/ws/shell`, notification streams, metrics |
| `internal/proxy` | HTTP, upload, event-stream and WebSocket proxying to a fort's services |
| `internal/oidc`, `internal/account` | sign-in (OIDC with PKCE), and the apps' stored sign-in per fort |
| `internal/passport` | the web server's check of session cookies at the fort's sign-in service |
| `internal/discovery`, `internal/notify` | Pylon's service list; notification streams and the bell |
| `internal/wire` | the shared Proto messages, mapped onto `internal/domain`; nothing else imports Proto; `browserv1`, `shellv1`: the messages of the browser and shell bridges |
| `internal/netx`, `internal/httpx` | clients for the adapters; answering callers, for the server and the proxy |
| `internal/store`, `internal/config` | SQLite or Postgres storage; `config.yaml` |
| `internal/host`, `internal/loopback` | the apps' private backend, reachable by their own WebView only |
| `internal/blackbox`, `internal/testfort` | the contract, checked against the running server; a fort for tests |

Notifications, preferences, the shell's settings (`/api/shell-preferences`), replay cursors and `/ws/shell` belong to one signed-in user of the fort. The web
server asks the sign-in service whose session a request has before it reads anything else: `401` without one, `503`
when it can't tell. Changes, `/ws/shell` and WebSockets to services must come from Scope's own origin (`403`): the request's `Host`, or
`public_origin` in `config.yaml` behind a proxy that changes it. A user's notification streams run while they have a
shell open, with the token of their own session only, and end with it. The apps' private host has one user, whom the
loopback listener let in; what that user has is kept per fort, and `host` decides which fort is shown (`Switch`).

### Forts on plain HTTP

Self-hosted forts may be on `http`: Scope prefers `https` and warns, but never refuses them.

- **Apps** (`start_fort_login`): a host name without a scheme is tried over `https` first, then over `http`. If the fort or
  its provider turns out to be on `http` on another machine, the answer is `http_fallback_required`, and the shell asks the
  user. With `allowInsecureHttp: true` the sign-in goes on. The stored `http` addresses are that consent: later refreshes
  use them without asking. Forts on this computer (`127.0.0.1`, `::1`, `localhost`) need none.
- **Browsers:** the shell shows a warning when its own page is on `http` on another machine. Cookies then have neither
  `Secure` nor the `__Host-` prefix.
- A provider on `https` that names an endpoint on `http` is always refused.

### Signing in with a browser

`server.BrowserAuth` signs browsers in with OpenID Connect at the provider that Pylon's `GET /api/discovery` names
(authorization code with PKCE, public client). Passkeys are the provider's: its page runs the ceremony, as its domain is
the one they belong to. Email and password at the fort's own sign-in service remain as the other way in.

- **To deploy:** register `https://<address>/auth/callback` as a redirect URI of the fort's client, next to the apps'. Prefer
  a provider on `https`, with a certificate that Scope trusts: then all of its addresses must be on `https`, also on the
  same machine. A self-hosted fort may have its provider on plain `http`, which must then name a `jwks_uri`. Either way its `issuer`
  must be exactly the `issuer_url` that Pylon names, a trailing slash included; this is checked again before every refresh.
  Set `public_origin` if a proxy changes `Host`.
- **A reverse proxy in front** that shares the fort's host between Scope and others (`/id`, `/pylon`, …) must remove
  Scope's cookies (`workfort_session` and `workfort_signin`, with and without `__Host-`) from requests to the others and
  from their `Set-Cookie`, and must leave `/auth/callback` to Scope. Browsers send a host's cookies to all of its paths.
- **Cookies:** the browser gets random IDs only, `HttpOnly`, `SameSite=Lax`, and over HTTPS `Secure` with the `__Host-`
  prefix, so that a sibling subdomain can't set them. No backend gets them or can set them, the sign-in service included.
- **One login per browser:** signing in with OpenID Connect ends an earlier email and password login. The session cookie
  outlives its session (400 days): while a browser has it, a password login doesn't count, so none comes back when the
  session ends. Only a new sign-in with email and password, or signing out, removes it. Such a sign-in is a `POST` to the
  sign-in service's `/v1/sign-in/email` from Scope's own page, answered with `better-auth.session_token` (or the same with
  `__Secure-`). It goes out without the earlier login's cookies and token. No other answer of that service changes the login.
- **The attempt** counts once and for 10 minutes, in the browser that began it. State, nonce, PKCE and the ID token's
  issuer, audience and expiry must fit; one for several audiences must name Scope's client as `azp`. Its signature
  isn't checked when it comes from the token endpoint over TLS: never treat a token from a browser this way. With a provider
  on plain `http` it must fit one of the keys at the `jwks_uri`, also after a refresh. Those keys come over plain `http` too, so this
  doesn't protect from someone who can change the traffic. The page to return to is a path on the same origin, else `/`.
- **The session** is in the server's memory with its tokens: it ends after 24 hours without use, after 7 days, when the
  server restarts, and when the provider refuses to refresh it or Sharkfin says that it was revoked (asked every minute). Refreshed tokens
  are used once they are known to be the same user's. Users are kept as `oidc:<issuer>#<subject>`, apart from the sign-in
  service's.
- **Changes** below `/forts/{fort}/api/` with such a session must come from Scope's own page (`403`).
- **Signing out** (`POST /forts/{fort}/api/sign-out`) ends the user's shells and the session here at once, then the ones at
  Sharkfin and the sign-in service, and the refresh token at the provider's `revocation_endpoint`. It answers `204`, or
  `200` with `"upstream_ended": false` when one of those didn't confirm it. It doesn't sign the user out of the provider
  itself.

`server`, `account` and `host` reach the outside through ports only: `domain.Store`, `internal/server/ports.go` and
`account.IdentityProvider`. `pkg/embed` and `internal/native` put the adapters (`store`, `oidc`, `passport`,
`discovery`, `proxy`, `notify`) behind them. The desktop's parts get what they need as options from `cmd/scope-desktop`, and
none imports another. `TestNothingGoesAroundThePorts` in `internal/boundaries` fails on an
import that goes around a port; a new adapter or entry point has to be named there.

### Which version runs where

The desktop and Android apps tell each fort that the user is signed in to which version of them runs, if the fort has
Sentinel: `POST /v1/connected-clients` (`workfort/sentinel/v1/connected_client.proto`), with the user's own login, at the
start, after a sign-in or a check for updates, and every 30 minutes. Nothing goes anywhere else, and signing in works the same
without Sentinel.

- **What:** version, system and its version, where the app was installed from (`main.channel`, set by each package's build; on
  Android the installer), whether there is a newer one, and when that was checked. No name of the computer or phone.
- **Which client:** a random ID per installation, in the database (`app_client`). The page can't read or change it.
- **Whether there is a newer one** is unknown until a check worked, and after one that failed. Unknown is never "up to date".
  The Android app outside Google Play can't check, so there it is always unknown.
- **It is no enrollment.** The app reads nothing out of the answer, so a fort can't ask for anything this way. Sentinel takes
  the user and the time from the request itself.
- After a crash the fort keeps the last report: the version that ran then, not proof of what is installed now.

### Inside another program

`pkg/embed` is the only package for other Go modules. `embed.Start` opens the database and serves one fort; the module has
a `Handler` for `/`, a `MetricsHandler` for a listener of its own, and `Close`. Unlike `scope-server`, it answers `404` below
`/forts/` for any other fort, also for one that the database still has. The shell isn't in the repository, so a program that
gets this module with `go get` can't use the tag `embed_web`: it has to pass the built shell as `Config.Web`.

Packages of these programs: [`packaging/`](../../packaging/README.md).

| Build tag | Meaning |
|---|---|
| `desktop` | the window code of `cmd/scope-desktop` |
| `embed_web` | the shell is inside; run `mise run build:go-web` first |
| `direct_download` | the desktop app looks for releases itself; never for a package manager or a store |
| `macos_device_bridge` | macOS: with the USB device bridge, which is off there otherwise |
| `appstore` | macOS: no private WebKit selectors, no updates |

The contract between the shell and an app is `docs/frontend/host-bridge.md`.

An app calls `native.Start`, then `Bootstrap` for every page it opens. It sends the `Boot` value once, as the
`X-Workfort-Boot` header of the first request to `Origin`, and gives `Token` to the main page only, for the
`X-Workfort-Loopback` header and the `workfort-token.<token>` WebSocket subprotocol. Never put either in a URL,
a log or a file.

Run the tests with `mise run test-go-scope`. `internal/blackbox/testdata/answers.txt` has the server's answers;
`UPDATE_ANSWERS=1` writes it again after a change that is meant.

`mise run test-go-desktop` checks the isolation of the desktop windows, in real ones, and the desktop's parts. On Linux it needs WebKitGTK 4.1,
`bwrap`, `xdg-dbus-proxy`, GStreamer's "good" plugins and Xvfb, and a system that lets a user make namespaces: WebKit's
sandbox is always on. See `docs/plans/go-desktop-host-lockdown.md`.

## Sudo approver (Linux)

`cmd/workfort-sudo-approver` (the root service) and `cmd/workfort-sudo-approve` (its wrapper) are in
`internal/sudoapprover`; see [`docs/sudo-approver.md`](../../docs/sudo-approver.md). Build them with cgo
(`mise run build:go-sudo-approver`): without it they can't see accounts from LDAP or SSSD, and refuse to look any up.

`mise run test-go-sudo-approver-root` runs `packaging/sudo-approver/root-test.sh`. It adds accounts and sudo rules: only for
throwaway machines, as in CI.
