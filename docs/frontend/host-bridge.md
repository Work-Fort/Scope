# Host bridge (`window.__WORKFORT_HOST__`)

How the shell works with the app that hosts it. The same build of the shell runs in two places:

| Where | How the shell knows | HTTP and WebSockets | Native commands |
|---|---|---|---|
| Loopback host: the Go core (`go/scope/internal/host`) under a thin native app | `window.__WORKFORT_HOST__` is set | real, on the page's own origin | `POST /_host/invoke` |
| Browser (`scope-server`) | it isn't | real | none |

This page is the contract between the shell and a loopback host, **version 1**. It is for whoever writes a host. Service UIs need none of it: they use `fetch`, `WebSocket` and the `__WORKFORT_*` globals in the [service contract](./service-contract.md) as before.

## Start

1. Native code calls `host.Start`, then `Bootstrap` for each page it opens. That returns `origin`, `boot`, `token`, `capabilities` and `preview_origin`: the only other origin that a frame of the page, and never the window, may go to.
2. At document start, before any script of the page and in the main frame of `origin` only, native code sets the object below. It must do so for **every** load of the page, reloads included.
3. It opens `origin` with `boot` in the `X-Workfort-Boot` header. That value works once.
4. A WebKit host also answers the HTTP Basic sign-in of `preview_origin`, and of no other address, with `Bootstrap.PreviewKey` as the password, and runs `loopback.PreviewScript` at the start of every page in a frame. WebKit keeps no cookie for a frame of another site over http, so this is how the previews' server knows its own WebView. Chromium hosts need neither. The key never goes to a page.

```ts
window.__WORKFORT_HOST__ = {
  version: 1,
  transport: 'loopback',
  platform: 'android',          // or 'desktop'
  token: '…',                   // Bootstrap's token
  capabilities: ['open_external_url', /* … */], // Bootstrap's capabilities
  hourCycle: 'h23',             // optional: the system's clock format, 'h12' or 'h23'
  pendingCallbackUrl: '…',      // optional: the workfort:// callback that started the app
  pendingRoute: '/forts/…',     // optional: the notification route that started the app
};
```

Set `pendingCallbackUrl` and `pendingRoute` for the first page of a launch only. A reload would otherwise replay them.

The shell takes the object before it does anything else, and replaces it with a frozen `{ version, transport, platform, capabilities }`. The token and the pending values are then no longer in the page's reach as data. If the version or a required field isn't what the shell knows, it logs an error and uses no host.

## Requests

The shell wraps `fetch`, `XMLHttpRequest` and `WebSocket` once, to add the token. The host must not wrap them too. Bodies, statuses and streams are untouched.

- Requests to the page's own origin get the header `X-Workfort-Loopback: <token>`.
- WebSockets to it get the subprotocols `workfort-loopback` and `workfort-token.<token>`, in front of the caller's own.
- Requests to other origins never get the token.

`EventSource` and `navigator.sendBeacon` can't carry the token, so the host refuses them. Read event streams with `fetch`.

## Commands

```http
POST /_host/invoke
{"command": "open_external_url", "args": {"url": "https://example.com"}}
```

`200` has the result as JSON (`null` for none). Every other status has `{"error": "<sentence for the user>"}`; the listener's own refusals are plain text. A command that isn't in `capabilities` gets `403`. The shell asks for these:

| Command | Arguments | Result |
|---|---|---|
| `get_oidc_session` | `fort` | the stored sign-in without its tokens, or `null` |
| `check_oidc_session` | `fort` | `{ authenticated, expires_at, identity }` |
| `start_fort_login` | `fort`, `fortUrl`, `redirectUri`, `allowInsecureHttp` (`false` by default) | `{ status: "ready", auth_url, state }`, or `{ status: "http_fallback_required", http_url, https_url, reason }`: the fort or its provider is on plain HTTP on another machine. Once the user agreed, ask again with `http_url` and `allowInsecureHttp: true` |
| `complete_oidc_callback` | `fort`, `callbackUrl` | the stored sign-in, or `{ status: "other_account", waiting }`: see [Outbox](#outbox) |
| `finish_sign_in` | `fort`, `discard` | as `complete_oidc_callback`, for the sign-in that waits: deletes the other account's items |
| `cancel_sign_in` | `fort` | `null`; drops the sign-in that waits. The earlier one and its items stay |
| `cancel_oidc_loopback` | | `null` |
| `oidc_logout` | `fort`, `discard` (`0` by default) | `null`, or `{ waiting }` when more than `discard` items wait in the fort's outbox. Then nothing changed |
| `outbox_open`, `outbox_put`, `outbox_remove` | `fort`, `service`, and `epoch`, `id`, `payload` | `{ status, epoch, items }`: see [Outbox](#outbox) |
| `outbox_waiting` | `fort` | `{ waiting }`: the items of all services and accounts in the fort's outbox |
| `open_external_url` | `url` (http or https) | `null` |
| `get_shell_preferences` | | `{ preferences: { [key]: string } }` |
| `set_shell_preferences` | `changes: { [key]: string \| null }` | `null` |
| `switch_fort` | `fort` | `null`; makes it the fort that the app shows (see [Forts](#forts)) |
| `add_fort` | `url`: a host name or an http(s) URL; `name`: what the user calls it, or `""` | `{ fort }`, the key of the new fort. It isn't opened, and it is asked nothing |
| `rename_fort` | `fort`, `name` (`""`: its address again) | `null` |
| `remove_fort` | `fort`, `discard` (`0` by default) | `{ fort }`, the fort that the app shows then. It signs out, and deletes the fort's sign-in, outbox, notifications, levels and stream positions on this device. Not for `local`. Or `{ waiting }`, as `oidc_logout` |
| `check_fort` | `fort` | `{ reachable }`: whether anything answers at its address, after 4 seconds at most. It sends no token |

The desktop host (`go/scope/cmd/scope-desktop`) adds this one:

| Command | Arguments | Result |
|---|---|---|
| `get_host_time_zone` | | the system's UTC offsets, as `web/shell/src/lib/time-zone.ts` reads them, or `null` |

and the desktop commands. Each part of the host lists its own:

| Part of `go/scope/internal` | Commands |
|---|---|
| `desktop` | `desktop_prefs_get`, `desktop_prefs_set`, `get_log_file`, `get_last_location`, `set_last_location` |
| `desktop/toast` | `show_desktop_notification`, `close_critical_notifications` |
| `desktop/update` | `get_app_update_state`, `check_for_app_update`, `dismiss_app_update`, `get_binary_updated`, `restart_workfort` |
| `downloads` | `start_media_download`, `list_media_downloads`, `cancel_media_download`, `retry_media_download`, `dismiss_media_download`, `reveal_media_download` |
| `devicebridge` | `get_device_bridge_status`, `set_device_bridge_enabled`, `set_device_kind_enabled`, `set_device_sharing_enabled`, `lend_device`, `extend_device_loan`, `take_back_device`, `lend_device_locally`, `take_back_local_device`, `check_shell_account`. Shells only go off with these |
| `local`, `local/apps` | `local_*`, `get_local_stack_updates`, `apply_local_stack_updates` |
| `scope-desktop` | `open_shell_account`; `open_shell_access` (`localId`): only show the window where the user chooses whom agents' commands run as, turns shells on, and says who can use one ([Shells](../desktop/device-bridge.md#who-can-turn-shells-on)) |
| `scope-desktop` | `new_browser_open`: shows the window to set up a browser for agents, and nothing else; `remove_browser` (`localId`): ends an isolated browser's permission and closes it ([Browsers](../desktop/device-bridge.md#browsers)). Only where the app can run one |
| `scope-desktop` | `printers_status`; `printers_add`: shows the window to add a 3D printer, and nothing else; `printers_share` (`id`, `enabled`); `printers_edit`, `printers_code` and `printers_reconnect` (`id`): only show the window where the user chooses what the fort can do, enters a new access code, or trusts the printer that answers now; `printers_credentials` (`id`): as `printers_code`, for [a request of a service UI](#requests-of-service-uis), and refused unless this computer connects the printer to the fort that is shown and the user is signed in there; `printers_remove` (`id`). None of them gets or returns an address, a serial number or an access code ([3D printers](../desktop/printers.md)) |
| `thiscomputer` (in `cmd/scope-desktop`) | `this_computer_status`; `this_computer_details`: what the Fort that [manages this computer](../workfort-device.md) knows about it; `this_computer_enroll_open`: shows the window to enroll it, and nothing else. That window and the notice before a restart have commands of their own, which the main page can't call |
| `sudoapproval` | `sudo_approval_summary`, `sudo_approval_open`, `sudo_approval_can_sign`, `sudo_approval_open_device`, `sudo_approval_open_jobs`, `sudo_approval_chimed` |
| `hardwarekey` (in `cmd/scope-desktop`) | `hardware_key_open` (`requestId`; `null`, opens the native window), `hardware_key_status` (`requestId`; one word). `certificate-renewal` is the renewal of the fort's [CA certificates](../hardware-key.md#renewing-ca-certificates) |
| `carenewal` | `certificate_renewal_pins`: `[{ fort, name, issuer, imported, state, installing_since, not_after }]`, the forts whose [CA certificates](../hardware-key.md#renewing-ca-certificates) can be renewed, as far as the app knows by itself. `state`: `installing` (the app waits for the end), `stopped` (opening the renewal installs again, without the key), `lost` (new signatures are needed) or `""`; `installing_since`: Unix seconds, only while `installing`; `not_after`: Unix seconds, left out until verified. `certificate_renewal_discover`: the same after asking every fort. `certificate_renewal_open` (`fort`, its address; `null`, opens the native windows). `certificate_renewal_import`: the user chooses a file with pins in the system's dialog and confirms it in a native window; the list, or `null` if they didn't. The event `workfort:certificate-renewal` says that the list may have changed. Its payload is `null`, `{ what: "signed" }` (the key has nothing more to do) or `{ what: "installed", not_after }` |

`start_media_download` takes `url`, the path of a service's file below `/forts/{fort}/api/`, and optionally `filename`. The host asks
the service for the signed link and saves the file from the storage itself. The page never gets the link.

The commands that show and answer `sudo` requests aren't among them. They belong to the approval window, which has a server,
cookie, token and policy of its own (`loopback.StartApproval`), and get `403` here.

The Android app (`android/`) has more. They are for `web/shell/src/lib/android-host.ts` only, which makes the shell's `window.WorkFortAndroid` of them. There is no JavaScript interface behind it.

| Command | Arguments | Result |
|---|---|---|
| `android_state` | | the phone's state, as in `workfort:android-state` below, with `pendingCallbackUrl` and `pendingRoute`. The host sends events only after this question, so listen first |
| `android_open_custom_tab` | `url` (http or https) | `null`; for sign-in and hardware-key ceremonies |
| `android_sudo_open` | `view`: `list`, `device` or `jobs` | `null`; opens the native window |
| `android_hardware_key_open` | `id` | `null`; opens the native window |
| `android_hardware_key_status` | `id` | one word |
| `android_notification_preferences_set` | `preferences` | the new state. `directNotifications: true` ends all push grants and keeps the app's own connection, at once; it only makes a difference where `status.pushAvailable` is `true` (Google Play builds) |
| `android_notification_permission`, `android_battery_exemption` | | `null`; Android asks the user |
| `android_push_retry` | | `null`; tries now to end the push grants for which `status.pushDisconnecting` is `true`. A `workfort:android-state` follows |
| `android_store_update_check` | | asks Google Play for an update: `{ supported, available, downloaded, availableVersionCode?, error? }`. `supported` is `false` in builds that aren't for Google Play |
| `android_store_update_open` | `listing` | `null`; restarts into a downloaded update, or opens Google Play's own update sheet. With `listing: true`, or if there is no sheet, the app's page in Google Play |
| `android_critical_dismiss` | `service`, `sourceId` | `null` |
| `android_sounds_set` | `service`, `sounds` | whether they were stored |
| `android_sound_mode` | `service`, `mode` | `null` |
| `android_sounds_retain` | `services` | `null` |
| `android_system_bars` | `dark` | `null` |
| `android_back_intercept` | `enabled` | `null` |

Without `start_oidc_login` in `capabilities`, the sign-in page has no manual form.

## Forts

An app can have several forts and shows one at a time. In a browser there is one, that of the server's configuration, and none of this applies.

- **Key and name.** A fort has a key, which is in every address and never changes, and a name (`label`) that the user can change. Show the name; without one of the user's it is the fort's address, or "Local WorkFort".
- **`GET /api/forts`** lists them by name: `name` (the key), `label`, `signed_in`, `direct` (signed in by the app itself), `oidc_issuer` (of a fort with a sign-in), `pylon` and `local`. It asks no fort anything, so it answers when one is down.
- **One is shown.** `switch_fort` says which. The page calls it before it asks for anything of that fort, and opens another fort with a new document, never within the page: the service UIs, drafts and badges of the earlier one end with it. The host then ends the earlier fort's `/ws/shell` and notification streams. It doesn't wait for a fort, so one that is down can be opened and left. The host opens the same fort at the next launch.
- **`?fort=<key>`.** Requests without a fort in their path (`/api/notifications…`, `/api/preferences…`, `/ws/shell`) take it, so that a page can't read or change what is another fort's while the app switches. Without it they are for the fort that is shown. `/ws/shell` answers `409` for any other fort.
- **`/forts/<key>/api/…` and `/forts/<key>/ws/…`** work for every fort that the user is signed in to. Each gets its own tokens only.

The desktop reads the notification streams of the fort that is shown. Android's native code gets those of the others with push messages, and stores them with their fort (`BellNative.applyFrame`).

`sudo` requests are answered through the fort they came from. Phones stay shared with the fort that was shown when the user turned sharing on; the status has it as `fort` and `fort_name`.

## Events

Native code dispatches these on `window` as a `CustomEvent`:

| Event | `detail` | When |
|---|---|---|
| `workfort:oidc-callback` | the callback URL | the system gave the app a `workfort://` callback |
| `workfort:signed-in` | `{ fort, error?, waiting? }` | a sign-in that the host completed by itself ended (`Options.SignedIn`). `error` is a sentence. With `waiting` it is held up: see [Outbox](#outbox). The shell asks the user, then sends the event again without it, with `cancelled: true` if they kept the items |
| `workfort:open-route` | the route | the user clicked a notification |
| `workfort:hour-cycle` | `{ hourCycle, is24Hour }` | the system's clock format changed |
| `workfort://…`, `local://…` | depends on the event | Desktop: the events of the parts above, such as `workfort://open-route`, `workfort://media-download`, `workfort://device-bridge-status` and `local://boot-progress` |
| `workfort:android-state` | `{ status, notificationPreferences, sudo, is24Hour, storeUpdatesSupported, soundSources }` | Android: the app came back to the front, a permission changed, or the push grants were brought up to date |
| `workfort:store-update` | as the answer of `android_store_update_check` | Android, Google Play builds: an update is downloaded and waits for a restart |
| `workfort:sudo-approvals` | `{ open, notices }` | Android: the number of open `sudo` requests changed |
| `workfort:android-back` | | Android: Back was pressed while `android_back_intercept` is on |

### Requests of service UIs

A service UI dispatches `workfort:open-printer-credentials` on `window` to let the user enter a new access code for a printer that a desktop app connects to the fort:

```js
const event = new CustomEvent('workfort:open-printer-credentials', { detail: { printerId }, cancelable: true });
window.dispatchEvent(event);
if (!event.defaultPrevented) showNote(); // a browser, a phone, or another computer's printer
```

`printerId` is Replicator's. When this app connects that printer to the fort that is shown, the shell calls `preventDefault()` and the app opens its own window; the code goes from there to the system's keychain. The event is only a request. The app checks the fort, the sign-in and the printer itself, and neither the event nor the page ever has a code.

## Settings

Nothing of the shell is kept in the browser or the WebView: no `localStorage`, `sessionStorage`, IndexedDB, Cache Storage or cookie that a script sets. Its settings are in a database. In the apps that is the host's (`shell_preferences`), and on the web it is `scope-server`'s (`user_shell_preferences`, SQLite or Postgres), where each signed-in user has their own, the same ones in every browser.

| | Apps | Web |
| --- | --- | --- |
| Read | `get_shell_preferences` | `GET /api/shell-preferences` answers `{ preferences: { [key]: string } }` |
| Change | `set_shell_preferences` | `PATCH /api/shell-preferences` with `{ changes: { [key]: string \| null } }`, from the shell's own page only |
| Signed out | the same settings | `401`; the shell starts with its defaults, and changes last as long as the page |

- The shell reads them once, before it loads any module that uses one, so there is no flash of the defaults. After 3 seconds without an answer it starts with the defaults.
- It sends every change at once. One request runs at a time. A failed one is tried again, and what is left is sent when the page goes away.
- Keys and values are opaque text. Keys have up to 512 bytes and values up to 256 KiB, and all changes of a request are stored or none.
- After a sign-in with a password the shell loads the page again when the user has settings. Signing in with OpenID Connect does that anyway.
- The colour scheme and the preset theme are in the page as the Go server sends it (`data-theme` and `data-void-theme` of `<html>`), so the first frame has them. A page waits up to a second for them.

This covers the colour scheme, theme, menu side, text zoom, clock format, sounds, notification schedule, last location, catalog address, an open ceremony's ID, and the local copy of `__WORKFORT_PREFERENCES__`.

In the shell's code, use `shellStorage` (`web/shell/src/lib/shell-storage.ts`). What belongs to one visit goes elsewhere: a route for another fort is in the address (`/forts/<fort>?open=…`, taken out at once), and the UI builds that the page was reloaded for are in `history.state`. `web/shell/src/browser-storage.test.ts` fails when the shell, the Chrome extension or the Android app names browser storage, `src/test-setup.ts` fails a unit test that reaches it, and `e2e/browser-storage.spec.ts` checks a real browser. Service UIs should keep settings with [`__WORKFORT_PREFERENCES__`](./service-contract.md).

**Clock format** (Settings > General) is `System`, `12-hour` or `24-hour`. `System` uses `hourCycle`. The other two override it everywhere, so no locale variable has to be set on Linux.

## Outbox

What a service UI could not send yet, in the host's database (`outbox_items`). Service UIs use [`__WORKFORT_OUTBOX__`](./service-contract.md#unsent-items-window__workfort_outbox__); this is what is behind it.

- **Whose it is.** Every item belongs to a fort, an account and a service. The host takes the account from its own stored sign-in (`oidc_sessions.owner_sub`), also while the session is expired, and ignores what the page says about it. A fort without sign-in has one local user. `fort` must be the one that is shown.
- **`service`** keeps the services' items and limits apart. It is no protection: every service UI runs in the same page and could name another one. So never put a token or another secret in an item.
- **`status`** is `ok`, or why nothing changed: `signed_out`, `stale`, `full`, `too_large` or `conflict` (another item has this ID). The same `id` with the same `payload` is `ok` again.
- **Limits:** 64 KiB for an item, 500 items and 4 MiB for a service in a fort. Nothing is ever deleted to make room.
- **What deletes items:** `outbox_remove`, and a wipe that the user agreed to: signing out, removing the fort, resetting Local WorkFort, or signing in as somebody else. Losing the connection, an expired session and a restart don't.
- **`discard`** is the number of items that the user was told of. If more wait by then, the host does nothing and returns the new number, so nothing is deleted unseen.
- **Another account** on a fort with waiting items: the host keeps the new sign-in in memory and the earlier one in place, until `finish_sign_in` or `cancel_sign_in`. A restart is a cancel.
- **`epoch`** goes up with every wipe and change of account, and outlives the fort. A write with an older one is `stale`, so a late request can't bring an item back or put it in another account's outbox.

## Security

- Every service UI runs in the shell's page with the shell's rights, so it can use every command. **No command may approve, sign, or return a token, key or other secret.** Approvals and hardware keys stay in native windows that the page can't reach.
- The listener checks each request itself (`go/scope/internal/loopback`). Taking the token out of the page's object only keeps it from being picked up by accident.
- Settings are not for secrets.

## Not covered yet

The macOS app has no device bridge, and leaves its commands out of `capabilities` ([checklist](../plans/go-ga-parity-checklist.md)). The shell hides what isn't in `capabilities`; `window.__WORKFORT_PROVIDER_SIGNIN__` exists only with `start_provider_sign_in`. No service has hardware-key requests yet, so each one is refused on the desktop and on Android.

## Changing it

New commands, events and optional fields may be added without a new version: the shell checks `capabilities` and ignores fields it doesn't know. Anything else needs a new `version`.

- Shell: `web/shell/src/lib/host.ts`, `web/shell/src/lib/shell-storage.ts`
- Host: `go/scope/internal/host`, `go/scope/internal/loopback`
- Desktop: `go/scope/cmd/scope-desktop`, `go/scope/internal/webview`, `go/scope/internal/clock`; how it is locked down: `docs/plans/go-desktop-host-lockdown.md`
- Android: `android/`, `go/scope/internal/native/mobile.go`, `web/shell/src/lib/android-host.ts`
- Outbox: `go/scope/internal/host/outbox.go`, `go/scope/internal/store/outbox.go`, `web/shell/src/lib/outbox.ts`
- Tests: `host.test.ts`, `android-host.test.ts`, `shell-storage.test.ts`, `e2e/loopback-host.spec.ts`, and `go/scope/internal/host/host_test.go`, `forts_test.go`
