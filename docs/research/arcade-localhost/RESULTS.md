# Results: local game addresses in real browsers

Measured on 2026-12-22 in GitHub Actions with a page at
`http://<random>.localhost:<port>`, in
[run 1](https://github.com/Work-Fort/Scope/actions/runs/50960703874) and
[run 2](https://github.com/Work-Fort/Scope/actions/runs/50961470895).

**Safari 27.2 does not work on macOS 15 or macOS 26. Chrome, Firefox and Edge pass everything on Linux,
Windows and both macOS versions.**

- On macOS 15, Safari does not find the name.
- On macOS 26, Safari drops the `__Host-` cookie over http.
- On macOS 26, Safari lets one name set a cookie for all of `localhost`.

| System | Browser | 1. Name resolves | 2. Secure context | 3. `__Host-` cookie | 4. IndexedDB after reload and restart | 5. Names isolated | 6. Wrong address refused |
|---|---|---|---|---|---|---|---|
| Linux (ubuntu-latest) | Chrome 159 | pass | pass | pass | pass | pass | pass |
| Linux (ubuntu-latest) | Firefox 162 | pass | pass | pass | pass | pass | pass |
| Linux (ubuntu-latest) | Edge 159 | pass | pass | pass | pass | pass | pass |
| Windows (windows-latest) | Chrome 159 | pass | pass | pass | pass | pass | pass |
| Windows (windows-latest) | Firefox 162 | pass | pass | pass | pass | pass | pass |
| Windows (windows-latest) | Edge 159 | pass | pass | pass | pass | pass | pass |
| macOS 15 | Chrome 159 | pass | pass | pass | pass | pass | pass |
| macOS 15 | Firefox 162 | pass | pass | pass | pass | pass | pass |
| macOS 15 | Edge 159 | pass | pass | pass | pass | pass | pass |
| macOS 15 | Safari 27.2 | **fail** | not tested | not tested | not tested | not tested | partly tested |
| macOS 26 | Chrome 159 | pass | pass | pass | pass | pass | pass |
| macOS 26 | Firefox 162 | pass | pass | pass | pass | pass | pass |
| macOS 26 | Edge 159 | pass | pass | pass | pass | pass | pass |
| macOS 26 | Safari 27.2 | pass | pass | **fail** | pass | **fail**: `Domain=localhost` cookies only | pass |

## Safari failures

Chrome, Firefox and Edge pass every check on both macOS versions.

- **macOS 15, name:** Safari shows "Safari Can't Find the Server" for every random name, whether the
  server listens on IPv4, IPv6 or both. The operating system lookup fails too (`ENOTFOUND`). The same
  lookup fails on Windows, but the browsers there resolve the name themselves.
- **macOS 26, cookie:** Safari resolves the name and calls the page a secure context, but does not
  store the `__Host-` Secure HttpOnly cookie sent over plain http. A cookie without Secure is stored.
  Run 2 also sent a Secure cookie without the prefix, and Safari dropped that too: it refuses Secure
  cookies on these http addresses altogether.
- **macOS 26, isolation:** one name can set a cookie with `Domain=localhost`, and Safari sends it to the
  other name, where scripts can read it too. Ordinary cookies, IndexedDB and localStorage stayed
  separate. Chrome, Firefox and Edge reject the `Domain=localhost` cookie.

### Diagnostic, not a pass: macOS 15 with a hosts entry

With the names added to the throwaway runner's hosts file, Safari on macOS 15 behaves as on macOS 26:
the same cookie and `Domain=localhost` failures, while secure context, IndexedDB and storage isolation
work. Fixing the name alone would not
make Safari work.

## How each check was made

1. **Name:** the page was loaded with the server on both loopback addresses, on `127.0.0.1` only and on
   `::1` only. All three worked for every browser marked pass. With both open, Chrome, Edge and Safari
   connected to `::1`, so they do try IPv6 first. Firefox used either address.
2. **Secure context:** `isSecureContext` is true and `crypto.subtle` exists.
3. **Cookie:** the server got the cookie back, and scripts could not see it.
4. **IndexedDB:** read after a reload, and after quitting and restarting the browser with the same
   profile. Safari was opened normally for the restart, because safaridriver discards its storage. The
   reload also passed through safaridriver.
5. **Isolation:** a second name looked for the first name's cookies, IndexedDB and localStorage, and
   tried to read a response from it.
6. **Refusal:** an unknown name, a wrong port, `127.0.0.1`, `[::1]` and bare `localhost` all got 421 and
   no content. A direct connection to the machine's LAN address was refused on every system, while a
   control listener on all interfaces answered there. On macOS 15, Safari could not resolve the unknown
   name or the wrong-port address, so those two requests never reached the server.

## What this means for the design

- **Safari must fail closed on macOS**, with the reason and an offer to open the game in Chrome, Firefox
  or Edge. Supporting Safari would need a different cookie or trust model, which is a design decision.
- **The browser check must test the cookie round trip**, not only that the page loads: Safari on macOS 26
  loads the page and reports a secure context, and still drops the cookie.
- **Trust only the `__Host-` cookie.** In Safari another name can plant cookies with any other name, so
  the game server must not rely on them.
- **Listen on both `127.0.0.1` and `::1`.** If only IPv4 is taken, another local program could take the
  same port on `::1`, which most of these browsers try first. This follows from the connection order;
  the takeover itself was not tested.

## Limits

- These are GitHub's runner images, not people's own computers. Browsers ran through WebDriver with fresh
  profiles, without extensions, proxies, VPNs or company policies.
- Only current browser versions were measured, and Linux only on Ubuntu, whose system lookup also
  resolves these names.
- Rows for macOS 15 come from run 1 only: its job in run 2 was cancelled before giving a result. Rows for
  Chrome, Firefox and Edge on macOS 26 come from run 2 only: in run 1 they did not start in time.
- Edge on Linux passed in run 1. In run 2 it passed everything up to the restart, then hung on its own
  new-tab page before opening the probe page, so that run says nothing about storage after a restart.
  The log shows it as `FAIL`. The probe now retries once and labels this case "restart not measured";
  that change has only been run locally, not in GitHub Actions.
