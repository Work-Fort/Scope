# Native Messaging protocol of the Chrome co-pilot

Between the extension and the WorkFort desktop app (`scope-desktop`), version 1.

Actions, answers, error codes and cancel outcomes are the messages of
`workfort.scope.v1` in
[`browser_bridge.proto`](https://github.com/Work-Fort/Proto/blob/master/proto/workfort/scope/v1/browser_bridge.proto).
Their rules are there and aren't repeated here. This file has what is around them:
the connection, sharing a tab, approvals and files.

    agent <- leased stream, binary Protobuf -> desktop app <- this protocol -> extension -> one tab

Each shared tab has a connection of its own, and everything below is about one of them.

## Connection

- The host is `app.workfort.browser_bridge`. The extension starts it with
  `chrome.runtime.connectNative`. There is no localhost listener. The host manifest
  must allow only this extension in `allowed_origins`.
  How the app is started and registered: `docs/desktop/device-bridge.md`.
- Frames are Chrome's: a 4-byte length in the byte order of the machine, then one
  JSON value in UTF-8. The agent's stream has big-endian lengths and binary
  Protobuf, so the host translates and doesn't copy frames.
- Chrome closes the connection when the host sends more than 1 MiB in one message.
  JSON is longer than Protobuf, so check the length of the JSON. The extension sends
  answers of up to 1 MiB in Protobuf, which are longer in JSON.
- The host writes nothing but frames to stdout.
- A connection has at most one shared tab at a time. The host takes a second `share` before
  the `share_ended` of the first for an error, and ends the connection. For several tabs the
  extension connects several times, and Chrome starts a host for each.
- The extension connects when its popup opens on a tab that isn't shared, unless it has a
  connection without a tab. It stays connected while the popup is open or the tab is shared.
  It never connects again by itself.
- Both send `hello` first. If the desktop app isn't running, the host exits without
  one. The popup shows `WorkFort desktop app is not running.` when there is no
  `hello` within 5 seconds, when the version is another, or when the host can't start.

## Messages

Every message is an object with exactly one key, the name of the message. Names are in
snake_case. `workfort.scope.v1` messages are ProtoJSON with proto field names: enums
by name, `uint64` as a decimal string, `bytes` in base64, default values left out.
`session_generation` is a decimal string everywhere. Origins are written as in
`browser_bridge.proto`, for example `https://shop.example`.

The extension refuses unknown messages and unknown fields, in actions too. So a request
with a debugger command, a path or a tab fails, and doesn't run without that field.
Within one version, the host sends nothing that isn't in this file.

### Extension to host

| Message | Fields | When |
| --- | --- | --- |
| `hello` | `protocol_version`, `extension_version` | first |
| `share` | `share_id`, `target_origin` | the user pressed **Share this tab**; the debugger isn't attached yet |
| `session_ready` | `share_id`, `session_generation`, `target_origin` | answer to `session_start`; the origin of the tab's address, empty if it isn't approved |
| `response` | a `BrowserBridgeResponse` | |
| `blocked` | `share_id`, `block_id`, `kind`, `origin`, `url` | a step to another website waits for the user |
| `block_gone` | `share_id`, `block_id` | nobody has to decide about it any more |
| `file_request` | `transfer_id`, `request_id`, `session_generation`, `file_id`, `origin` | an upload needs the content of a file |
| `file_received` | `transfer_id`, `offset` | the page has this many bytes of a file over 32 MiB |
| `file_cancel` | `transfer_id` | send no more of it |
| `share_files` | `share_id` | the user pressed **Share files**: the host opens its window for that |
| `open_device_access` | `share_id` | the user pressed **Edit access…**: the host opens its window with who can use the tab; only after `device_access_offered` |
| `tab_title` | `share_id`, `title`, `origin` | after `share` and when the title or the website of the page changes, only after `tab_title_wanted`; the title has up to 300 characters, and `origin` is empty for a page without a website |
| `share_ended` | `share_id`, `reason` | the tab isn't shared any more |

`kind` is `NAVIGATION` or `POPUP`. `reason` is `USER_STOPPED`, `TAB_CLOSED`,
`HOST_ENDED` (after `share_end`) or `FAILED` (the host broke this protocol).

### Host to extension

| Message | Fields | Meaning |
| --- | --- | --- |
| `hello` | `protocol_version` | |
| `tab_title_wanted` | | the host takes `tab_title`; only to an extension that knows it |
| `device_access_offered` | | the host takes `open_device_access`; only to an extension that knows it |
| `session_start` | `share_id`, `session_generation`, `agent_name`, `policy` | an agent's stream is verified and may begin; `agent_name` is optional, up to 200 characters |
| `policy` | `share_id`, `policy` | replaces what the user allows, at once |
| `request` | a `BrowserBridgeRequest` | |
| `decision` | `share_id`, `block_id`, `approved` | the user's answer to `blocked` |
| `file_chunk` | `transfer_id`, `name`, `mime_type`, `total_bytes`, `offset`, `data` | a part of a file |
| `file_refused` | `transfer_id`, `code` | `BROWSER_ERROR_CODE_FILE_NOT_APPROVED` or `BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH` |
| `session_end` | `share_id`, `session_generation` | the agent's stream ended; the tab stays shared |
| `share_end` | `share_id` | let go of the tab |

`policy` is `{"capabilities": ["BROWSER_CAPABILITY_CLICK", …], "approved_origins":
["https://shop.example"], "files": [{"file_id": "bf_7Q2", "origins":
["https://shop.example"]}]}`. What is left out is not allowed. Approval of the page's
own origin isn't implied by sharing: the host puts it in. `"allow_any_origin": true`
approves every `http` and `https` website, see
[Other websites and popups](#other-websites-and-popups). An extension from before that
field refuses it, like every unknown field, and ends the share (`FAILED`).

An entry of `files` is one file, or with `"folder": true` a folder: it then stands for
every file whose ID is its `file_id`, a dot and more, such as `bfolder_1.a7`, and is no
file itself. The host knows which files there are, so a file that is new in the folder
needs no new `policy`. `"allow_any_origin": true` in an entry lets the file go to every
`http` and `https` website; `origins`, which is always there, may then be empty. An
extension from before these two fields refuses them in the same way. A host from before
`share_files` and `file_received` ends the connection when it gets one.

What else an extension knows is in the build part of its `extension_version`, after the
`+`, as names with dots between them: `0.1.0+tab_title.open_device_access`. A host from
before them takes any version. Either side can be older:

| In the version | The host may send | After which the extension may send |
| --- | --- | --- |
| `tab_title` | `tab_title_wanted` | `tab_title` |
| `open_device_access` | `device_access_offered` | `open_device_access` |

Without `device_access_offered` the popup has no **Edit access…**. The title and its website
are for the user, in the app's own Settings: the host never passes them on to the fort or the
agent, or logs them. `open_device_access` changes nothing by itself: the user chooses in the
app's window.

## Sharing and sessions

A **share** is one tab, from **Share this tab** until its end. The user picks the tab
in the popup. No message can name one, and a share never moves to another tab. A
**session** is one stream of an agent on that share, with one `session_generation`. A
share can have several sessions, one after the other.

    extension                                host
    share {share_id, target_origin}     ->
                                        <-   session_start {generation 7, agent_name, policy}
    session_ready {7, target_origin}    ->        host sends BrowserBridgeHello to the agent
                                        <-   request {…}
    response {…}                        ->
                                        <-   session_end {7}      the agent's stream is lost
                                        <-   session_start {8, …} it is back

- The host makes the generations: each greater than all before it, also after a
  restart. The extension ignores a `session_start` that isn't greater than the last
  one of the share, and any message with another `share_id`.
- `session_start` ends the session before it, without answers. Nothing is replayed.
- `element_ref`s outlast a session, as each command of `scope-browser` is one of its own.
  They are gone when the page loads another document, when the debugger detaches, when the
  share ends, and when a session starts with another `agent_name` than the one before.
  Without an `agent_name` the agent counts as another one each time.
- Requests that arrive without a session get no answer. The host has been told already,
  or has ended the session itself.
- `target_origin` of `session_ready` goes into the agent's `BrowserBridgeHello`. The
  host fills in the rest. Don't offer a `max_screenshot_chunk_bytes` below 524288, as
  the extension sends chunks of that size.
- After 100000 requests in one generation, new actions get `QUEUE_FULL`, because used
  `request_id`s are never forgotten. `cancel` still works. The host then starts a new
  generation; the user's grant isn't affected.
- Without a session the page is left alone: nothing is blocked.

**The debugger** isn't attached by a share or a session, as the browser shows a bar in every
window while it is. It attaches with the first action that needs the page, and detaches after
15 seconds without an action. The tab stays shared, the host isn't told, and the next action
attaches it again. It stays while an action runs, and while a `blocked` step waits for its
`decision`. `get_capabilities`, `list_approved_files` and, while it is detached, a `wait` with
`duration_ms` don't need it, nor does an action that is refused because the website of the tab
isn't approved. If the browser doesn't let it attach, the action fails with `INVALID_REQUEST`
and `not_executed`.

If the browser takes the debugger away while the tab is open, or puts another tab in the place
of the shared one (`tabs.onReplaced`), the share and its `share_id` stay. The running action
fails with `INVALID_REQUEST`, except a `wait` with `duration_ms`; without `not_executed` it may
have happened already. What was `blocked` gets `block_gone`. The next action attaches again.
Only if the tab is gone, or the new one shows no website, does the share end, with `TAB_CLOSED`.

**End of a share.** On **Stop sharing this tab**, **Stop** or **Stop all** in the list of the other shared tabs, Cancel in the browser's own bar, or a closed
tab, the extension sends, in this order: an error for each open request (`CANCELLED` or
`TARGET_CLOSED`), the same error for the session with an empty `request_id`, and
`share_ended`. Nothing more happens on the page from the first of these on, except that the tab
can leave an empty page (see "Other websites and popups"). Then the debugger detaches, after a
second at most. After `share_end`, or when the connection is lost, open requests get
no answers. Whether a standing grant stays is for the desktop app to know.

## Requests

As in `browser_bridge.proto`. What this extension decides itself:

- One action runs at a time and 32 can wait. `timeout_ms` is 30000 by default.
- Cancel outcomes, one to one: `CANCELLED_BEFORE_EXECUTION`, `CANCELLED_IN_FLIGHT`,
  `ALREADY_COMPLETED`, `NOT_FOUND`. The cancelled request gets its own `CANCELLED`
  first.
- Only the main frame is used. Iframes are left out of snapshots, `visible_text` and
  screenshots, and take no clicks or files, **even when their origin is approved**.
  That is narrower than `workfort.scope.v1` allows.
- In a screenshot, iframes are hidden for a moment. If the extension can't be sure that
  they were, it refuses with `ORIGIN_APPROVAL_REQUIRED`.
- `INVALID_REQUEST` is also for an element that is gone, hidden, covered or of the wrong
  kind, and for a page that didn't load, as there is no code of its own for these.
- A question of the page (`confirm`) during an action gets "no".
- A `request` that can't be read ends the session with `INVALID_REQUEST`; the share
  stays. Any other message that can't be read ends the share (`FAILED`) and the
  connection.

## Other websites and popups

While a session is live and the debugger is attached, the main frame can go only to approved
origins. That is checked before a request leaves, for redirects too, and whoever caused it,
the user included. While the debugger is detached nothing is held back, but no action is done
on a page whose origin isn't approved. If the main frame may not go somewhere:

1. The page stays where it is, and the host gets `blocked`. Its `url` is for the user:
   never pass it on to the agent, or log it.
2. The action that caused it fails with `ORIGIN_APPROVAL_REQUIRED` or `POPUP_BLOCKED`.
   Until the decision, further actions fail the same way, with `not_executed`.
3. `decision` with `approved: true` adds the origin to this session and goes there in
   the same tab, also for a popup. With `false` the page stays. The action isn't done
   again. Put the origin into later `policy` messages too, as these replace the list.

A page that only leads on, such as the first page of a sign-in, can be empty when what it leads
to is blocked. The tab doesn't stay on it: after `decision` with `approved: false`, and when the
session or the share ends before the decision, it goes back to the page where it was before the
action, in the tab's own history. That page needs no approval, as the tab was there already. A
page that shows something stays. So does one that took the place of the page before in the history.

A `navigate` that is interrupted, by `cancel`, its timeout or the end of the session, is stopped
only while the page before is still there. After that the new page loads to its end, as half of
it could be empty.

The extension logs what it blocks, and how it leaves the tab, to the console of its service
worker, at the level Verbose: origins only, never a path or a query.

With `allow_any_origin` in `policy`, every `http` and `https` origin is approved, and
nothing of that is `blocked`. A popup doesn't open a window then either: its page opens
in the same tab, and the action behind it succeeds. A step that was waiting when such a
`policy` arrives goes on at once, with `block_gone` and without a `decision`. Addresses
without a web origin (`file:`, `chrome:`, `javascript:`, `data:`, or with a user name or
password) are still refused, and `files` still go only to their own `origins`. It ends
with a `policy` without it, or with the share; the host repeats it in the `policy` of
each `session_start` until then.

A newer block takes the place of an older one, which gets `block_gone`. An address
without a web origin is refused without `blocked`.

Links and forms that would open a window are stopped inside the page. A window that a
script opens is closed as soon as the browser reports it, so its first request **may
already have left**. The extension never attaches to such a window. A form that wants a
window is just refused, as its fields can't be sent later.

## Files

The host never sends a path, and the extension never asks for one. The user chooses the
files in a window of the desktop app, which the popup asks for with `share_files`. It can
come at any time while the tab is shared, also without a session.

**A list of files** (`list_approved_files`) is a request like the others for the
extension: it waits for its turn, needs `UPLOAD_APPROVED_FILE`, and can be cancelled. But
only the host knows the files. The extension answers with an `approved_files` that has
nothing but the `cursor` of the request, as its `next_cursor`. The host never passes that
on: it puts the page of the list that begins there in its place, or an error.

**An upload** has one `file_id`, or several `file_ids` for a field that takes several:

1. The extension checks every ID and the page's origin against `policy`. If one of them is
   refused, nothing is asked for or attached. Then it sends a `file_request` for one file
   after the other.
2. The host checks the approval for `origin` again. It sends `file_refused`, or the
   content in `file_chunk`s: in order, without gaps, each with the same `total_bytes`,
   and small enough for the 1 MiB limit (512 KiB before base64 is fine). An empty file
   is one chunk with empty `data`. `name` is what the website sees: a file name without
   `/` or `\`.
3. The extension passes each chunk on to its isolated world in the page, which the website
   can't see. When all files are there it checks `policy` again, and attaches them in one
   step with a last check of the document and its origin. The website gets all or nothing.

A file can have any size. Of one over 32 MiB, the host sends at most 4 MiB more than the
last `file_received` says, so that it doesn't pile up in the browser's memory; the
extension sends one after each chunk but the last. Up to 32 MiB there is no
`file_received`, and the host doesn't wait. A chunk that breaks these rules fails the
action with `INVALID_REQUEST`. Large files need a longer `timeout_ms` than the default.
