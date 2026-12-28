# Go desktop host: lockdown brief

For `workfort-architect`, to sign off before Slice 6. Flow item `wi_4510879b` (slice 5 of 8), 2026-12-28.
Code: `go/scope/internal/webview`, `go/scope/internal/clock`, `go/scope/cmd/scope-desktop`. `src-tauri/` and `crates/`
are unchanged, and the Tauri app still ships.

## Decision

**A thin native WebView host of our own, not Wails v3.** It uses WebKitGTK on Linux, WKWebView on macOS and WebView2 on
Windows, over the same private Go server as Android.

| | Proven | How |
|---|---|---|
| Linux | **Yes**, with WebKit's sandbox on | All tests pass in real windows |
| Windows | **Not run yet** | Compiles for x86-64 and arm64. The same tests run in CI once the pull request is open |
| macOS | **Neither compiled nor run yet** | No Apple SDK here. CI compiles it and runs the same tests |

**Sign-off for macOS and Windows should wait for a green `Go desktop WebView host` job on all three systems.** Workers
can't start GitHub CI before the publish gate.

## Why not Wails

Read in the source of Wails v3.2.0, except where noted.

- **The bridge can't be turned off.** Each window gets a script message handler named `external`, and no option removes
  it. From the page's main frame, Wails takes `wails:drag`, `wails:resize:…` and `wails:runtime:ready` without checking
  the origin. Every service UI runs in that main frame.
- **The runtime call is open by default:** clipboard, dialogs, window control, events, quit. The first prototype's main
  window read the clipboard through it (`wi_b84f2c20`). A custom `Transport` or middleware could close this route, but
  not the message handler.
- **It has no way to pass our bootstrap value.** A window takes a URL and no request headers, so the secret would have to
  go into the URL.
- **It never turns on WebKitGTK's sandbox**, and it has no option for that or for a separate cookie store per window.

Closing all that means a fork. What we would keep from Wails is opening a window and loading a page, which is the part
that our host does itself. Android came to the same result (`wi_e9651f0c`).

On Windows we use one small library, `wailsapp/go-webview2` (MIT), only to find and start the installed WebView2. We
call WebView2's own interfaces ourselves: that library's generated bindings leave out inherited methods, so a call to
`ICoreWebView2_2` or later reaches the wrong one.

## How it is locked down

**The page gets no bridge at all.** No window has a message handler, a custom scheme or a host object. The only way to
native code is HTTP to the window's own private server.

**The server is the window's identity.** Each window has its own server, port, secrets, cookie store and list of
commands. An approval window is a second server whose list has `approve`; the main window's server doesn't know that
command. A page can't claim to be another window, because no message carries a window name.

| | Linux | macOS | Windows |
|---|---|---|---|
| Bridge | none registered | none registered | web messages and host objects off |
| Bootstrap value, once, as a header | `load_request` | `loadRequest` | `NavigateWithWebResourceRequest` |
| Page token | start script, top frame only | start script, main frame only | start script; checks frame and origin itself, as WebView2 runs it in every frame |
| Leaving our origin | refused in `decide-policy` | refused in the navigation delegate | cancelled in `NavigationStarting`, frames too |
| New windows | none | none | none |
| Permissions (camera, location, …) | all denied | camera and microphone denied | all denied |
| Clipboard reading by script | off (`javascript-can-access-clipboard`) | WebKit's default: the user must choose Paste | denied as a permission |
| Cookies and storage | in memory, per window | in memory, per window | InPrivate, own folder, deleted at the end |
| Process sandbox | `bwrap`, turned on by us | WebKit's own | WebView2's own |
| Developer tools | off | off | off |
| Server name | random `wf-….localhost` | `127.0.0.1` | random `wf-….localhost` |

A link that the user clicks opens in the system's browser. Downloads are refused for now.

**Server checks** (from slices 1 to 4): port chosen by the system, single-use bootstrap value, exact `Host` and `Origin`,
`Sec-Fetch-Site`, HttpOnly SameSite=Strict cookie, and the page token on every call and WebSocket. The policy has
`'wasm-unsafe-eval'` in `script-src` and `https:` in `media-src`.

## Test results

`mise run test-go-desktop` opens real windows. The page under test is hostile: it runs in the shell's own realm and has
kept the page token, which the real shell hides.

Linux, 2026-12-28: WebKitGTK 2.54.3, Fedora 45, kernel 7.3.11, sandbox on. **All tests passed.**

| Test | What it shows |
|---|---|
| `TestSandbox` | The page's process has its own user, mount and PID namespaces, a system call filter and no new privileges, and can't see a file of the user |
| `TestPageHasNoNativeAPI` | 28 attempts, all refused: Wails and Tauri globals, message handlers, `/wails/runtime`, clipboard, camera, location, approving by command or on the other server, frames, pop-ups, leaving, closing or moving the window. The approver got nothing; then the approval window approved exactly once |
| `TestSecretsOfALaunch` | A used or old bootstrap value, a wrong host, origin or frame, and a token without its cookie are refused. No secret in the URL, page, storage or log. After a restart the old port and secrets are dead |
| `TestForeignPage` | A website in a WebView of the same process, holding the real page token, gets nowhere with `fetch`, script, frame or WebSocket |
| `TestPageCanWork` | WASM runs. Media from `https:` isn't blocked by the policy; from `http:` it is. Clock format and time zone reach the page |
| `TestSignInThroughTheBrowser` | PKCE sign-in from the page, through `xdg-open`, back to `127.0.0.1`. A wrong state is refused. The page never gets a token |

**Do the tests notice a hole?** I opened three on purpose, one at a time:

| Hole | Result |
|---|---|
| A message handler registered | fails, as it should |
| Clipboard setting on | fails: the page read what another window had copied |
| Navigation always allowed | fails: the page left and the test timed out |
| Permission handler allows all | **still passes.** The test machine has no camera or location service, so on Linux the tests don't prove this handler |

The unchanged shell also starts in this host and shows its sign-in form. I checked that on a screenshot, with the sandbox
off.

**How the sandbox was tested.** The worker's container hides parts of `/proc`, so `bwrap` can't start in it. The tests ran
in an emulated machine (QEMU) with Fedora's unchanged kernel instead, as a normal user, on Xvfb.

**Not tested:** a real desktop with a GPU or Wayland; a real browser (on Linux the test's `xdg-open` runs `curl`; on macOS
and Windows the test follows the address itself); playing a real signed video or a STEP model.

## Clock and time zone

- **Clock format:** the host reads the system's setting and passes it as `hourCycle`. The shell's own Clock Format setting
  still wins; that code is unchanged. The host looks for a change every 5 minutes.
- **Time zone:** a new command, `get_host_time_zone`, gives the shell the system's UTC offsets, as the Tauri app does. The
  only change in `web/shell` is that `time-zone.ts` now asks a loopback host too.
- **Windows** gives no IANA zone name (`systemZone` is `null`). The shell doesn't use the name.

## Trade-offs to decide on

1. **Linux needs the sandbox to start.** Without `bwrap` or `xdg-dbus-proxy` the application says so and ends. If the
   system forbids user namespaces, WebKit ends the process. There is no fallback without the sandbox. Ubuntu 24.04 limits
   these namespaces, so our package there probably needs an AppArmor profile; CI lifts the limit for the test. **I
   recommend keeping it strict** and shipping the profile. The Tauri app doesn't turn the sandbox on today.
2. **macOS uses `127.0.0.1`,** because WebKit on macOS 15 can't find names under `.localhost`
   (`docs/research/arcade-localhost`). Cookies there aren't tied to a port. The page can't reach another port, since the
   policy and the navigation rule both refuse it, and no other browser shares the cookie store.
3. **Desktop proxies on Linux:** GNOME's proxy exceptions don't cover names under `.localhost`, so a proxy could have
   received our secrets. The host never uses one for `http`. For `https` it uses only `HTTPS_PROXY`, not GNOME's setting.
4. **All service UIs share the shell's rights,** as on Android. That is safe only while no command approves, signs or
   returns a secret. Approvals need their own window and server.

## For Slice 6

- Port the approval window onto a second server, as in the test.
- Downloads, notifications, tray, updates, single instance, restart after a WebView crash.
- macOS: the menu (without it Cmd+C and Cmd+V don't work), and `NSAllowsLocalNetworking` in `Info.plist`.
- Linux packages: `bubblewrap`, `xdg-dbus-proxy` and GStreamer's "good" plugins. Without the last, a page with media hung
  in the tests.
- The WebKitGTK workarounds in `src-tauri` (`atk_guard.rs`, `linux_video.rs`, `webkit_crash.rs`).

## Run it again

```sh
mise run test-go-desktop -v
cd go/scope && go build -tags desktop ./cmd/scope-desktop
./scope-desktop -web ../../web/shell/dist -db /tmp/scope.db
```

The window code needs the build tag `desktop`, so the web server and Android builds don't need a WebView.
