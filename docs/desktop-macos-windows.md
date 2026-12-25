# WorkFort desktop on macOS and Windows

Status: implemented for single-host GA (#workfort#680, #workfort#1136); the
real-hardware checklist at the end is still open.

WorkFort Desktop (`src-tauri/` + `web/shell/`) shipped on Linux first. This
document covers what differs on macOS (Apple Silicon and Intel) and Windows
(x64), how the installers are built, signed and published, and what must be
checked on real machines before GA.

## 1. Platform parity matrix

| Area | Linux (WebKitGTK) | macOS (WKWebView) | Windows (WebView2) |
|---|---|---|---|
| App origin | `tauri://localhost` | `tauri://localhost` | `http://tauri.localhost` (`https://` only with `useHttpsScheme`, which we don't set) |
| Fort WebSockets the page builds | `ws://localhost/forts/...` | `ws://localhost/forts/...` | `ws://tauri.localhost/forts/...` |
| `fetch` shim (non-GET fort API → `proxy_http`) | yes | yes | yes |
| WebSocket shim (→ `ws://127.0.0.1:<port>`) | yes | yes | yes |
| Media (`window.__WORKFORT_MEDIA__`, loopback proxy) | yes | yes | yes |
| OIDC callback | loopback `http://127.0.0.1:<port>/auth/callback` (RFC 8252) | same | same (binding `127.0.0.1` raises no firewall prompt) |
| Native toasts | `notify-rust`, click opens the route | plugin toast, click not routed (gap) | plugin toast, click not routed (gap) |
| Critical notifications | pinned toast (critical urgency, no timeout) until clicked, closed or read elsewhere; window attention; repeats | plugin toast, not pinned (gap); Dock icon bounces until focused; repeats | plugin toast, not pinned (gap); taskbar button flashes until focused; repeats |
| Download progress outside the window | launcher entry (`com.canonical.Unity.LauncherEntry` over D-Bus, `workfort.desktop`; KDE and GNOME docks) | Dock icon; unknown size shows an empty bar | taskbar button |
| Binary replaced while running | device and inode of the running file; restart by `exec` in the same process, so `workfort.service` stays up | device and inode; starts the new app, then exits | creation time, change time and size; starts the new app, then exits |
| Clock hour cycle | GNOME `clock-format`, else `LC_TIME` `t_fmt` | `AppleICUForce24HourTime` / `AppleICUForce12HourTime`, else the locale's short time pattern (CoreFoundation) | `LOCALE_STIMEFORMAT` of the user locale |
| Time zone offsets | libc `localtime_r` (system tzdata) | libc `localtime_r` (system tzdata) | `SystemTimeToTzSpecificLocalTimeEx` on the active dynamic zone (Windows Update rules) |
| Time zone name | `$TZ`, else `/etc/localtime` → `zoneinfo/...` | `$TZ`, else `/etc/localtime` → `/var/db/timezone/zoneinfo/...` | zone key name (e.g. `Mountain Standard Time`) → IANA via CLDR `windowsZones` (territory `001`) |
| Window decorations | none (`decorations: false`; the top bar is the drag region) | native (traffic lights, full screen) | native (caption buttons, Snap layouts, resize borders) |
| TLS roots | OS trust store (`rustls-tls-native-roots`) | Keychain (same feature) | Windows certificate store (same feature) |
| Proxy | `HTTP(S)_PROXY` / `NO_PROXY` | env + System Settings proxies | env + Internet Options (registry) proxies |

Code:

- Origins and shims: `web/shell/src/lib/mobile.ts` (`isTauriOrigin`,
  `isSameAppOrigin`, `shouldProxyFetch`, `rewriteWsUrl`); tests for all three
  origins in `web/shell/src/lib/app-origin.test.ts`.
- Hour cycle: `src-tauri/src/hour_cycle.rs` (`hour_cycle_from_ldml` parses both
  ICU and Windows patterns: `H`/`k` 24-hour, `h`/`K` 12-hour, quoted text is
  literal).
- Time zone: `src-tauri/src/time_zone.rs`, `time_zone/windows.rs`,
  `time_zone/windows_zones.rs`. Only the offsets decide whether the shell
  overrides the WebView's zone (`web/shell/src/lib/time-zone.ts`); the zone
  name is informational. On Windows it is CLDR's territory-`001` pick, so
  Alberta (`Mountain Standard Time`) reports `America/Denver`, while the
  offsets still follow Windows' own rules (UTC-6 year-round once Windows
  ships the change).
- Downloads: `src-tauri/src/media_download/in_app.rs`, shared with iOS; the
  progress outside the window: `in_app/taskbar.rs`. iOS saves to the app's Documents
  folder, has neither notifications nor "Show in folder", and needs
  `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` in its
  `Info.plist`, once `src-tauri/gen/apple` exists, for the Files app to show it.
- Replaced binary and restart: `src-tauri/src/binary_update.rs`.
- Decorations: `create_main_window` in `src-tauri/src/lib.rs`.

### Native toasts

On macOS and Windows, `desktop_notify::show` uses `tauri-plugin-notification`,
which shows the toast but reports no activation. A click therefore does not
open the message route (Linux does, through `notify-rust` actions). Wiring it
needs platform hooks, tracked as follow-up work:

- macOS: an `UNUserNotificationCenter` delegate (`didReceiveNotificationResponse`)
  reading the route from `userInfo`. Needs a signed app bundle; unsigned
  builds may not be allowed to post notifications at all.
- Windows: a WinRT `ToastNotification` with an `Activated` handler, under the
  installer-registered AppUserModelID (`com.workfort.app`); the NSIS installer
  creates the Start-menu shortcut that carries it.

Until then, the in-app bell (`bell_routes.rs`) is the way to reach the message.

## 2. Installers and updates

| Platform | Target | Artifact on the GitHub Release | Notes |
|---|---|---|---|
| macOS Apple Silicon | `aarch64-apple-darwin` | `workfort-desktop-macos-arm64.dmg` | built on `macos-15` |
| macOS Intel | `x86_64-apple-darwin` | `workfort-desktop-macos-x64.dmg` | cross-built on `macos-15` |
| Windows x64 | `x86_64-pc-windows-msvc` | `workfort-desktop-windows-x64-setup.exe` | NSIS, **per-user** (`bundle.windows.nsis.installMode: currentUser`): installs under `%LOCALAPPDATA%`, no administrator rights, which corporate users usually lack |
| Windows x64 | `x86_64-pc-windows-msvc` | `workfort-desktop-windows-x64.msi` | WiX, per-machine, for managed (Intune/GPO) deployment |

All installers are listed in the release's `SHA256SUMS` next to the Linux CLI
assets. Asset names carry no version, so
`https://github.com/<owner>/<repo>/releases/latest/download/<asset>` links stay
stable.

The version comes from the release tag: `build-desktop` writes it (without the
`v`) into `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` before
building, so the app, the `.dmg` and the MSI ProductVersion match the tag.

WebView2: the NSIS/MSI installers keep Tauri's default
`downloadBootstrapper` mode. Windows 10 (current builds) and 11 ship WebView2;
offline machines without it need the Evergreen standalone installer first.

### Auto-update contract (not enabled yet)

Updates use the Tauri updater plugin once it is added:

- Endpoint: `https://github.com/<owner>/<repo>/releases/latest/download/latest.json`.
- `latest.json` (to be generated by `build-desktop` + `release` when the updater lands):

  ```json
  {
    "version": "0.45.0",
    "notes": "<release notes>",
    "pub_date": "2026-12-18T00:00:00Z",
    "platforms": {
      "darwin-aarch64": { "url": ".../WorkFort_aarch64.app.tar.gz", "signature": "<minisign>" },
      "darwin-x86_64": { "url": ".../WorkFort_x64.app.tar.gz", "signature": "<minisign>" },
      "windows-x86_64": { "url": ".../workfort-desktop-windows-x64-setup.exe", "signature": "<minisign>" }
    }
  }
  ```

- Update artifacts are signed with the Tauri updater key (secrets
  `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the public
  key goes in `plugins.updater.pubkey`), independent of OS code signing.
- macOS updates need `bundle.createUpdaterArtifacts: true` (`.app.tar.gz`);
  Windows updates reuse the NSIS installer in `passive` mode, which keeps the
  per-user install.
- Linux keeps updating through the AUR package; the updater stays off there.

## 3. Code signing and notarization

Signing is optional. `build-desktop` only exports a variable when its secret is
set, so builds are unsigned until the secrets exist, and signed from the next
release on without workflow changes. The project's code signing policy (who
may sign what, and the privacy statement) is in
[`CODE_SIGNING.md`](../CODE_SIGNING.md).

### macOS (GitHub Actions secrets)

| Secret | Meaning |
|---|---|
| `APPLE_CERTIFICATE` | Developer ID Application certificate + key, `.p12`, base64 |
| `APPLE_CERTIFICATE_PASSWORD` | password of that `.p12` |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: <Org> (<TEAMID>)` |
| `APPLE_API_ISSUER` | App Store Connect API issuer ID (notarization) |
| `APPLE_API_KEY` | App Store Connect API key ID (notarization) |
| `APPLE_API_PRIVATE_KEY` | contents of `AuthKey_<KEYID>.p8`; the job writes it to a file and sets `APPLE_API_KEY_PATH` |

Signing turns on when `APPLE_CERTIFICATE` and `APPLE_SIGNING_IDENTITY` are set;
notarization (and stapling, done by the Tauri bundler) when all three
`APPLE_API_*` secrets are set as well. Without them the app is ad-hoc signed
(`bundle.macOS.signingIdentity: "-"`), which Apple Silicon requires to run at
all; users then allow it once under System Settings > Privacy & Security >
Open Anyway.

### Windows

Windows signing takes the first option that is configured:

1. **SignPath Foundation** (free code signing for open-source projects; see
   [`CODE_SIGNING.md`](../CODE_SIGNING.md) for the policy) when
   `SIGNPATH_API_TOKEN` and `SIGNPATH_ORGANIZATION_ID` are set;
2. a custom sign command (`WINDOWS_SIGN_COMMAND`);
3. an Authenticode `.pfx` (`WINDOWS_CERTIFICATE`);
4. otherwise the build is unsigned.

#### SignPath Foundation

| Secret / variable | Meaning |
|---|---|
| `SIGNPATH_API_TOKEN` (secret) | API token of a SignPath user with the *Submitter* role on the project (a CI user) |
| `SIGNPATH_ORGANIZATION_ID` (variable) | SignPath organization ID (a UUID) |
| `SIGNPATH_PROJECT_SLUG` (variable) | SignPath project slug; default `workfort-desktop` |
| `SIGNPATH_SIGNING_POLICY_SLUG` (variable) | signing policy slug; default `release-signing` |
| `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` (variable, optional) | artifact configuration slug; empty uses the project's default |

The SignPath project needs a GitHub.com trusted build system linked to
`Work-Fort/Scope`, so SignPath can check that each artifact came from this
repository's `release-cli.yml` run on a GitHub-hosted runner. `build-desktop`
grants its token `actions: read` for that.

Tauri's bundler writes the bundle type (`__TAURI_BUNDLE_TYPE_VAR_NSS` or
`_MSI`, read by the updater) into `workfort.exe` right before it packs each
installer, which would break a signature made earlier. The SignPath path
therefore runs on `windows-latest` as follows:

1. `tauri build --no-bundle` compiles `workfort.exe`; the job writes two
   copies of it, `workfort-nsis.exe` and `workfort-msi.exe`, each already
   stamped with its bundle type.
2. Signing request 1: the two copies are uploaded with
   `actions/upload-artifact@v4` and signed by
   `signpath/github-action-submit-signing-request@v3`
   (`wait-for-completion: true`).
3. `tauri bundle --bundles nsis`, then `--bundles msi`, each from its signed
   copy. The stamp is already in the file, so the bundler leaves it alone
   (it logs a `Failed to add bundler type to the binary` warning, which is
   expected here). The job then checks that the copies are still `Valid` for
   `Get-AuthenticodeSignature`.
4. Signing request 2: the NSIS `-setup.exe` and the `.msi` are uploaded and
   signed the same way, then go through the usual collect step, so the signed
   files and their hashes are what end up in the release and in `SHA256SUMS`.

Each release therefore needs two signing requests. If the signing policy
requires manual approval, an approver must approve both; each step waits up
to one hour (`timeout-minutes: 180` for the job). If SignPath rejects a
request or the wait times out, the Windows build fails and the release ships
without Windows installers rather than with unsigned ones. The NSIS
uninstaller that the installer writes out is not signed.

Artifact configuration for the SignPath project (GitHub artifacts reach
SignPath as a ZIP; one configuration covers both requests):

```xml
<?xml version="1.0" encoding="utf-8"?>
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <zip-file>
    <pe-file path="*.exe" max-matches="unbounded">
      <authenticode-sign/>
    </pe-file>
    <msi-file path="*.msi" min-matches="0" max-matches="unbounded">
      <authenticode-sign/>
    </msi-file>
  </zip-file>
</artifact-configuration>
```

#### Sign command or certificate

| Secret / variable | Meaning |
|---|---|
| `WINDOWS_CERTIFICATE` (secret) | Authenticode code-signing certificate, `.pfx`, base64 |
| `WINDOWS_CERTIFICATE_PASSWORD` (secret) | password of that `.pfx` |
| `WINDOWS_SIGN_COMMAND` (secret) | alternative: a Tauri `signCommand` (`%1` is the file), for Azure Trusted Signing or an HSM/cloud key where no `.pfx` exists |
| `WINDOWS_TIMESTAMP_URL` (variable) | RFC 3161 timestamp server; default `http://timestamp.digicert.com` |

With a `.pfx` the job imports it into the runner's user certificate store and
passes `certificateThumbprint`, `digestAlgorithm: sha256` and `timestampUrl` to
`tauri build --config`. The app binary, the NSIS installer and the MSI are all
signed. Unsigned builds work and show a SmartScreen warning ("More info" >
"Run anyway"). EV certificates on hardware tokens can't be used from hosted
runners; use SignPath or `WINDOWS_SIGN_COMMAND` with a cloud signer instead.

## 4. CI

- `ci.yml` `desktop-check`: on a single `macos-15` runner (`aarch64-apple-darwin`:
  `cargo test`; then `x86_64-apple-darwin`: `cargo check --tests`, cross-compiled) and
  `windows-latest` (`x86_64-pc-windows-msvc`: `cargo test`), after building
  `web/shell` (embedded by `generate_context!`).
- `release-cli.yml` `build-desktop`: runs after `tag` when a release is cut,
  in parallel with the Linux CLI build. Both macOS DMGs are built in sequence
  on one `macos-15` runner (one `desktop-macos-<tag>` artifact), so a release
  waits for only one macOS runner. `release` waits for it but still
  publishes the CLI (and `aur` still runs) if a desktop build fails, with a
  warning in the run.
- `rerun-unassigned-jobs.yml`: GitHub cancels a queued job that gets no hosted
  runner within about 15 minutes. On 2026-12-23 that hit about half of our macOS
  jobs, because GitHub was short of macOS arm64 runners; it is not a limit on our
  account. Such a job has no steps and the annotation "The job was not acquired by
  Runner of type hosted even after multiple attempts". This workflow re-runs those
  jobs of `CI` and `Release CLI`, up to 6 attempts per run (about 95 minutes).
  It does nothing when any job failed for another reason, or when a pull request
  has a newer run. A re-run release adds the missing DMGs to the existing GitHub
  release. The workflow only takes effect from `master`.

## 5. Local mode container runtimes

Local mode (`docs/local-mode-design.md`) talks to a Docker Engine API. The
**host-side** endpoint the app's orchestrator connects to differs per OS; the
socket mounted **into Flow's container** is always the Unix socket inside the
runtime's Linux VM (`/run/workfort/engine.sock` in the container).

| Runtime | macOS host endpoint | Windows host endpoint | In-VM socket mounted into Flow |
|---|---|---|---|
| Docker Desktop | `~/.docker/run/docker.sock` (`/var/run/docker.sock` when the "default Docker socket" option is on) | `//./pipe/docker_engine` (`npipe:////./pipe/docker_engine`) | `/var/run/docker.sock` |
| OrbStack | `~/.orbstack/run/docker.sock` | n/a | `/var/run/docker.sock` |
| Colima | `~/.colima/default/docker.sock` (`~/.colima/<profile>/docker.sock`) | n/a | `/var/run/docker.sock` |
| Podman machine | `podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}'` | `//./pipe/podman-machine-default` (`podman machine inspect --format '{{.ConnectionInfo.PodmanPipe.Path}}'`) | `/run/podman/podman.sock` (rootful machine) |

Preflight order: `DOCKER_HOST`, then the active Docker context
(`docker context inspect`), then the table above, then the Podman machine.
Windows named pipes are host-only: they are never mounted into containers.

## 6. Corporate networks

- **Trust store:** `reqwest` and `tokio-tungstenite` use
  `rustls-tls-native-roots`, so roots installed by IT (Keychain on macOS, the
  Windows certificate store, the distro bundle on Linux) are trusted,
  including TLS-inspection proxies. WebView2 and WKWebView use the OS store
  natively.
- **System proxy:** `reqwest` has the `system-proxy` feature: macOS System
  Settings proxies (System Configuration) and Windows Internet Options proxies
  (registry) apply on top of `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`.
  Loopback (`127.0.0.1`, `localhost`) is never proxied.
- **PAC / WPAD:** not evaluated by `reqwest`. The WebViews follow PAC files;
  Rust-side calls (fort proxy, token refresh, WebSocket proxy) need an
  explicit proxy (env variable or a manual system proxy). Document this for
  PAC-only networks.
- **Authenticated proxies:** basic credentials in the proxy URL
  (`http://user:pass@proxy:3128`) work; NTLM/Kerberos (Negotiate) proxies are
  not supported by `reqwest`. Workaround: a local authenticating forwarder
  (e.g. Px, CNTLM) set as the proxy.
- `tokio-tungstenite` (fort WebSockets) does not use proxies; fort
  WebSockets need a direct route or a transparent proxy.

## 7. Real-hardware verification checklist

Run on an Apple Silicon Mac, an Intel Mac and a Windows 11 x64 machine (a
standard, non-admin user on Windows), with the release installers.

- [ ] Install: `.dmg` drag-install (unsigned: Open Anyway flow); NSIS
      per-user install without a UAC prompt; MSI per-machine install;
      uninstall leaves no running processes.
- [ ] Window: native title bar; minimize, maximize, close; Windows Snap
      layouts (Win+Z, drag to edge); macOS full screen; resize from edges.
- [ ] Sign-in: remote fort OIDC via the loopback callback in the system
      browser; token refresh after expiry.
- [ ] Chat: WebSockets connect (Windows `ws://tauri.localhost/forts/...` is
      rewritten to the loopback proxy); sending messages (non-GET via
      `proxy_http`); attachments upload and download (media proxy).
- [ ] Clock: switch 24-hour time (macOS Date & Time; Windows Region > Long
      time `HH:mm:ss` vs `h:mm:ss tt`), reload the app, check service times.
- [ ] Time zone: set America/Edmonton (macOS) / Mountain Standard Time
      (Windows); times follow the OS offset, and the shell overrides the
      WebView only when the two disagree.
- [ ] Notifications: a toast appears for a new mention (click routing is a
      known gap, see "Native toasts").
- [ ] Downloads: a large attachment shows progress in the top bar and on the
      Dock icon / taskbar button, which clears at the end; Cancel, Retry and
      Show in folder work.
- [ ] Upgrade while running: replace the app while WorkFort runs in the menu bar
      / notification area; the restart card shows when the window opens, and
      **Restart** opens the new version with no second icon left.
- [ ] Corporate network: behind a system proxy with a custom root CA, sign-in
      and chat work without `HTTPS_PROXY` set.
- [ ] Local mode: preflight finds Docker Desktop, OrbStack, Colima and Podman
      machine (macOS) / Docker Desktop and Podman machine (Windows).
- [ ] **Docker Desktop security check (#workfort#692, Pylon `wi_7b18b57d`):**
      from a worker container on macOS and on Windows, a local OIDC sign-in
      **without** `oidc.client_secret` must fail, both directly (published
      `127.0.0.1` port) and via `host.docker.internal`.
- [ ] Signed builds (once secrets exist): `codesign -dv --verbose=4` and
      `spctl -a -vv` pass and the ticket is stapled (`xcrun stapler validate`);
      `Get-AuthenticodeSignature` reports `Valid` for the app, setup `.exe`
      and `.msi`.
