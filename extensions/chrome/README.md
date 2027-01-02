# Chrome co-pilot extension

Lets agents work in tabs of the user's own browser, once the user shares them in the
popup, one by one. It works in Chrome, Chromium, Brave and Edge, version 125 or
later. It talks only to the WorkFort desktop app, over Native Messaging:
[`PROTOCOL.md`](PROTOCOL.md). The app's side is described in
[`device-bridge.md`](../../docs/desktop/device-bridge.md#browsers).

    mise run extension:build   # makes extensions/chrome/dist
    mise run extension:test    # type check, unit tests and build
    mise run extension:zip     # builds, and makes dist/workfort-chrome-extension.zip

`SCOPE_VERSION=v1.2.3` sets the version in the built manifest; without it, it is the one
in `package.json`. How releases get into the Chrome Web Store:
[`chrome-web-store.md`](../../docs/chrome-web-store.md).

To try it, open `chrome://extensions`, turn on developer mode, choose **Load
unpacked** and select `extensions/chrome/dist`.

| File | What it does |
| --- | --- |
| `src/protocol.ts` | the messages, and the strict reader for those of the desktop app |
| `src/copilot.ts` | the shared tabs, and the popup |
| `src/connection.ts` | one connection to the desktop app, with its one shared tab |
| `src/session.ts` | the requests of one session: order, cancel, timeout, stale generations |
| `src/tab.ts` | the actions, the gates for navigation and popups, and when the debugger comes and goes |
| `src/debuggee.ts` | the only place that sends debugger commands, from a fixed list |
| `src/log.ts` | the log in the console of the extension's worker, without full addresses |
| `src/popup.ts`, `src/popup.css` | the popup, made of stock Voidable with the Aurora theme; its texts are approved, so change none on your own |
| `src/toolbar.ts` | the dot in the toolbar icon: blue while the tab in front waits for an agent, green while one is connected. In front of a tab that isn't shared it is for all others: green if an agent is connected to any of them |
| `src/page.ts` | functions that run in the page, in an isolated world |
| `public/` | manifest, icons and the popup's markup |

`test/fixtures/` has the contract cases of `Work-Fort/Proto` that apply here.
