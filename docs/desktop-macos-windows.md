# WorkFort desktop on macOS and Windows

Status: implemented for single-host GA (#workfort#680, #workfort#1136); the
real-hardware checklist at the end is still open.

WorkFort Desktop (`go/scope/cmd/scope-desktop` + `web/shell/`) shipped on Linux first. This
document covers what differs on macOS (Apple Silicon and Intel) and Windows
(x64), how the installers are built, signed and published, and what must be
checked on real machines before GA.

## 1. Platform parity matrix

| Area | Linux (WebKitGTK) | macOS (WKWebView) | Windows (WebView2) |
|---|---|---|---|
| App origin | `http://127.0.0.1:<random port>` ([host bridge](frontend/host-bridge.md)) | same | same |
| OIDC callback | loopback `http://127.0.0.1:<port>/auth/callback` (RFC 8252) | same | same (binding `127.0.0.1` raises no firewall prompt) |
| Native toasts | D-Bus notification; a click opens the message | `osascript`; a click doesn't open the message (gap) | WinRT toast through PowerShell; a click doesn't open the message (gap) |
| Critical notifications | pinned toast (critical urgency, no timeout) until clicked, closed or read elsewhere; window attention; repeats | toast, not pinned (gap); Dock icon bounces until focused; repeats | toast, not pinned (gap); taskbar button flashes until focused; repeats |
| Download progress outside the window | none; it shows in the app | same | same |
| USB phones for the fort | yes | not in the app (build tag `macos_device_bridge`) | yes |
| Shells for the fort | yes | yes | PowerShell and WSL |
| Binary replaced while running | device and inode of the running file; restart by `exec` in the same process, so `workfort.service` stays up | device and inode; starts the new app, then exits | creation time, change time and size; starts the new app, then exits |
| Clock hour cycle | GNOME `clock-format`, else `LC_TIME` `t_fmt` | `AppleICUForce24HourTime` / `AppleICUForce12HourTime`, else the locale's short time pattern (CoreFoundation) | `LOCALE_STIMEFORMAT` of the user locale |
| Time zone offsets | libc `localtime_r` (system tzdata) | libc `localtime_r` (system tzdata) | `SystemTimeToTzSpecificLocalTimeEx` on the active dynamic zone (Windows Update rules) |
| Time zone name | `$TZ`, else `/etc/localtime` → `zoneinfo/...` | `$TZ`, else `/etc/localtime` → `/var/db/timezone/zoneinfo/...` | zone key name (e.g. `Mountain Standard Time`) → IANA via CLDR `windowsZones` (territory `001`) |
| Window decorations | the window manager's | native (traffic lights, full screen) | native (caption buttons, Snap layouts, resize borders) |
| TLS roots | OS trust store | Keychain | Windows certificate store |
| Proxy | `HTTP(S)_PROXY` / `NO_PROXY` | same; not System Settings | same; not Internet Options |

Code, below `go/scope/internal`: `webview` (windows), `desktop` (tray, notifications, single instance, `update`: new
releases and a replaced program), `clock` (hour cycle and time zone), `downloads`, `loopback` and `host` (the page's
private server). Only the time zone's offsets decide whether the shell overrides the WebView's zone
(`web/shell/src/lib/time-zone.ts`); its name is informational.

## 2. Installers and updates

| Platform | Artifact on the GitHub Release | Notes |
|---|---|---|
| macOS Apple Silicon | `workfort-desktop-macos-arm64.dmg` | macOS 13 or later |
| macOS Intel | `workfort-desktop-macos-x64.dmg` | cross-built on the same Apple Silicon runner |
| Windows x64 | `workfort-desktop-windows-x64-setup.exe` | NSIS, **per-user**: installs under `%LOCALAPPDATA%`, no administrator rights, which corporate users usually lack |
| Linux x64, arm64 | `workfort-desktop-linux-<amd64\|arm64>.tar.xz` | with `install.sh` and an AppArmor profile; on Arch Linux use the AUR package |

There is no MSI any more. All files are listed in the release's `SHA256SUMS`. Their names carry no version, so
`https://github.com/<owner>/<repo>/releases/latest/download/<asset>` links stay stable. The version comes from the release
tag (`SCOPE_VERSION`).

The app looks for a new release itself and offers the download ([`packaging/`](../packaging/README.md)); the user installs it.
Linux packages from the AUR leave that to pacman.

## 3. Code signing and notarization

Signing is optional. `release-cli.yml` calls `go-packages.yml` with `sign: true` and the secrets below; a pull request's
build never gets them. Builds are unsigned until the secrets exist, and signed from the next release on without workflow
changes. The project's code signing policy (who may sign what, and the privacy statement) is in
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

Signing turns on when `APPLE_CERTIFICATE` and `APPLE_SIGNING_IDENTITY` are set; notarization when all three `APPLE_API_*`
secrets are set as well. `build:go-macos` then signs the app with the hardened runtime and the camera entitlement (`packaging/macos/WorkFort.entitlements`), and notarizes and staples the app and
the disk image. Without them the app is ad-hoc signed, which Apple Silicon requires to run at all; users then allow it once
under System Settings > Privacy & Security > Open Anyway.

### Windows

Windows signing takes the first option that is configured:

1. **SignPath Foundation** (free code signing for open-source projects) when `SIGNPATH_API_TOKEN` and
   `SIGNPATH_ORGANIZATION_ID` are set;
2. a custom sign command (`WINDOWS_SIGN_COMMAND`);
3. an Authenticode `.pfx` (`WINDOWS_CERTIFICATE`);
4. otherwise the build is unsigned.

In each case `workfort.exe` is signed first, then packed (`build:go-windows installer`), then the installer is signed. The
uninstaller that the installer writes out is not signed.

#### SignPath Foundation

| Secret / variable | Meaning |
|---|---|
| `SIGNPATH_API_TOKEN` (secret) | API token of a SignPath user with the *Submitter* role on the project (a CI user) |
| `SIGNPATH_ORGANIZATION_ID` (variable) | SignPath organization ID (a UUID) |
| `SIGNPATH_PROJECT_SLUG` (variable) | SignPath project slug; default `workfort-desktop` |
| `SIGNPATH_SIGNING_POLICY_SLUG` (variable) | signing policy slug; default `release-signing` |
| `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` (variable, optional) | artifact configuration slug; empty uses the project's default |

The SignPath project needs a GitHub.com trusted build system linked to `Work-Fort/Scope`, so SignPath can check that each
artifact came from this repository's `release-cli.yml` run on a GitHub-hosted runner. The job's token has `actions: read`
for that.

For open-source projects SignPath also [checks](https://docs.signpath.io/trusted-build-systems/github) that all jobs leading
up to a signing request ran on GitHub-hosted runners. `release-cli.yml` runs its Linux and macOS jobs on Blacksmith's runners,
so settle this before setting the two values above: a rejected request fails the Windows build.

Each release needs two signing requests, one for the program and one for the installer. If the signing policy requires manual
approval, an approver must approve both. If SignPath rejects a request or the wait times out, the Windows build fails and
nothing unsigned is published in its place.

Artifact configuration for the SignPath project (GitHub artifacts reach SignPath as a ZIP; one configuration covers both
requests):

```xml
<?xml version="1.0" encoding="utf-8"?>
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <zip-file>
    <pe-file path="*.exe" max-matches="unbounded">
      <authenticode-sign/>
    </pe-file>
  </zip-file>
</artifact-configuration>
```

#### Sign command or certificate

| Secret / variable | Meaning |
|---|---|
| `WINDOWS_CERTIFICATE` (secret) | Authenticode code-signing certificate, `.pfx`, base64 |
| `WINDOWS_CERTIFICATE_PASSWORD` (secret) | password of that `.pfx` |
| `WINDOWS_SIGN_COMMAND` (secret) | alternative: a command (`%1` is the file), for Azure Trusted Signing or an HSM/cloud key where no `.pfx` exists |
| `WINDOWS_TIMESTAMP_URL` (variable) | RFC 3161 timestamp server; default `http://timestamp.digicert.com` |

`.github/scripts/sign-windows.ps1` does both. Unsigned builds work and show a SmartScreen warning ("More info" > "Run
anyway"). EV certificates on hardware tokens can't be used from hosted runners; use SignPath or `WINDOWS_SIGN_COMMAND` with
a cloud signer instead.

## 4. CI

- `ci.yml` tests the desktop parts on Linux, macOS and Windows (`go-desktop`), and builds every package through
  `go-packages.yml`, unsigned.
- `release-cli.yml` builds the same packages, signed, and attaches them to the release. It sets `use_blacksmith`, so its Linux
  and macOS jobs run on Blacksmith's runners; those of `ci.yml` stay on GitHub's. Windows is always on GitHub's.
- `rerun-unassigned-jobs.yml`: GitHub cancels a queued job that gets no hosted runner within about 15 minutes. Such a job
  has no steps and the annotation "The job was not acquired by Runner of type hosted even after multiple attempts". This
  workflow re-runs those jobs of `CI` and `Release CLI`, up to 6 attempts per run (about 95 minutes). It does nothing when
  any job failed for another reason, or when a pull request has a newer run. The workflow only takes effect from `master`.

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

- **Trust store:** Go verifies with the system's store, so roots installed by IT (Keychain on macOS, the Windows certificate
  store, the distro bundle on Linux) are trusted, including TLS-inspection proxies. The WebViews use the same store.
- **Proxy:** the app's own calls follow `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` only (`go/scope/internal/netx`). It does not
  read the proxies of macOS's System Settings or Windows' Internet Options, nor PAC files, as the Tauri app did in part: such
  a network needs the variables. Loopback (`127.0.0.1`, `localhost`) is never proxied.
- **Authenticated proxies:** basic credentials in the proxy URL (`http://user:pass@proxy:3128`) work; NTLM/Kerberos
  (Negotiate) proxies don't. Workaround: a local authenticating forwarder (e.g. Px, CNTLM) set as the proxy.

## 7. Real-hardware verification checklist

Run on an Apple Silicon Mac, an Intel Mac and a Windows 11 x64 machine (a
standard, non-admin user on Windows), with the release installers.

- [ ] Install: `.dmg` drag-install (unsigned: Open Anyway flow); NSIS
      per-user install without a UAC prompt;
      uninstall leaves no running processes.
- [ ] Window: native title bar; minimize, maximize, close; Windows Snap
      layouts (Win+Z, drag to edge); macOS full screen; resize from edges.
- [ ] Sign-in: remote fort OIDC via the loopback callback in the system
      browser; token refresh after expiry.
- [ ] Chat: WebSockets connect; sending messages; attachments upload and
      download.
- [ ] Clock: switch 24-hour time (macOS Date & Time; Windows Region > Long
      time `HH:mm:ss` vs `h:mm:ss tt`), reload the app, check service times.
- [ ] Time zone: set America/Edmonton (macOS) / Mountain Standard Time
      (Windows); times follow the OS offset, and the shell overrides the
      WebView only when the two disagree.
- [ ] Notifications: a toast appears for a new mention (a click
      doesn't open it yet, see the table).
- [ ] Downloads: a large attachment shows progress in the top bar; Cancel, Retry and
      Show in folder work.
- [ ] Upgrade while running: replace the app while WorkFort runs in the menu bar
      / notification area; the restart card shows when the window opens, and
      **Restart** opens the new version with no second icon left.
- [ ] Corporate network: behind a proxy with a custom root CA, sign-in and chat
      work with `HTTPS_PROXY` set.
- [ ] Local mode: preflight finds Docker Desktop, OrbStack, Colima and Podman
      machine (macOS) / Docker Desktop and Podman machine (Windows).
- [ ] **Docker Desktop security check (#workfort#692, Pylon `wi_7b18b57d`):**
      from a worker container on macOS and on Windows, a local OIDC sign-in
      **without** `oidc.client_secret` must fail, both directly (published
      `127.0.0.1` port) and via `host.docker.internal`.
- [ ] Signed builds (once secrets exist): `codesign -dv --verbose=4` and
      `spctl -a -vv` pass and the ticket is stapled (`xcrun stapler validate`);
      `Get-AuthenticodeSignature` reports `Valid` for the app and
      the setup `.exe`.
