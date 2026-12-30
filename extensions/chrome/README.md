# Chrome co-pilot extension

Lets an agent work in one tab of the user's own browser, once the user shares that
tab in the popup. It works in Chrome, Chromium, Brave and Edge, version 125 or
later. It talks only to the WorkFort desktop app, over Native Messaging:
[`PROTOCOL.md`](PROTOCOL.md). The desktop app's side isn't built yet.

    mise run extension:build   # makes extensions/chrome/dist
    mise run extension:test    # type check, unit tests and build

To try it, open `chrome://extensions`, turn on developer mode, choose **Load
unpacked** and select `extensions/chrome/dist`.

| File | What it does |
| --- | --- |
| `src/protocol.ts` | the messages, and the strict reader for those of the desktop app |
| `src/copilot.ts` | the one shared tab, the connection and the popup |
| `src/session.ts` | the requests of one session: order, cancel, timeout, stale generations |
| `src/tab.ts` | the actions, and the gates for navigation and popups |
| `src/debuggee.ts` | the only place that sends debugger commands, from a fixed list |
| `src/page.ts` | functions that run in the page, in an isolated world |
| `public/` | manifest and popup; its texts are approved, so change none on your own |

`test/fixtures/` has the contract cases of `Work-Fort/Proto` that apply here.
