# Host bridge (`window.__WORKFORT_HOST__`)

How the shell works with the app that hosts it. The same build of the shell runs in three places:

| Where | How the shell knows | HTTP and WebSockets | Native commands |
|---|---|---|---|
| Loopback host: the Go core (`go/scope/internal/host`) under a thin native app | `window.__WORKFORT_HOST__` is set | real, on the page's own origin | `POST /_host/invoke` |
| Tauri app | `window.__TAURI_INTERNALS__` is set | through the shims in `mobile.ts` | Tauri IPC |
| Browser (`scope-server`) | neither | real | none |

A loopback host takes precedence over Tauri. In Tauri and in the browser nothing changed.

This page is the contract between the shell and a loopback host, **version 1**. It is for whoever writes a host. Service UIs need none of it: they use `fetch`, `WebSocket` and the `__WORKFORT_*` globals in the [service contract](./service-contract.md) as before.

## Start

1. Native code calls `host.Start`, then `Bootstrap` for each page it opens. That returns `origin`, `boot`, `token` and `capabilities`.
2. At document start, before any script of the page and in the main frame of `origin` only, native code sets the object below. It must do so for **every** load of the page, reloads included.
3. It opens `origin` with `boot` in the `X-Workfort-Boot` header. That value works once.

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
| `start_fort_login` | `fort`, `fortUrl`, `redirectUri` | `{ status: "ready", auth_url, state }` |
| `complete_oidc_callback` | `fort`, `callbackUrl` | the stored sign-in |
| `cancel_oidc_loopback` | | `null` |
| `oidc_logout` | `fort` | `null` |
| `open_external_url` | `url` (http or https) | `null` |
| `get_shell_preferences` | | `{ preferences: { [key]: string } }` |
| `set_shell_preferences` | `changes: { [key]: string \| null }` | `null` |

The desktop host (`go/scope/cmd/scope-desktop`) adds this one:

| Command | Arguments | Result |
|---|---|---|
| `get_host_time_zone` | | the system's UTC offsets, as `web/shell/src/lib/time-zone.ts` reads them, or `null` |

and the Tauri app's desktop commands, by the same names, arguments and results. Each part of the host lists its own:

| Part of `go/scope/internal` | Commands |
|---|---|
| `desktop` | `desktop_prefs_get`, `desktop_prefs_set`, `set_default_loan_minutes`, `get_log_file`, `get_last_location`, `set_last_location` |
| `desktop/toast` | `show_desktop_notification`, `close_critical_notifications` |
| `desktop/update` | `get_app_update_state`, `check_for_app_update`, `dismiss_app_update`, `get_binary_updated`, `restart_workfort` |
| `downloads` | `start_media_download` (new), `list_media_downloads`, `cancel_media_download`, `retry_media_download`, `dismiss_media_download`, `reveal_media_download` |
| `devicebridge` | `get_device_bridge_status`, `set_device_bridge_enabled`, `lend_device`, `extend_device_loan`, `take_back_device` |
| `local`, `local/apps` | `local_*`, `get_local_stack_updates`, `apply_local_stack_updates` |
| `sudoapproval` | `sudo_approval_summary`, `sudo_approval_open`, `sudo_approval_can_sign`, `sudo_approval_open_device`, `sudo_approval_open_jobs`, `sudo_approval_chimed` |
| `hardwarekey` (in `cmd/scope-desktop`) | `hardware_key_open` (`requestId`; `null`, opens the native window), `hardware_key_status` (`requestId`; one word) |

`start_media_download` takes `url`, the path of a service's file below `/forts/{fort}/api/`, and optionally `filename`. The host asks
the service for the signed link and saves the file from the storage itself. The page never gets the link.

The commands that show and answer `sudo` requests aren't among them. They belong to the approval window, which has a server,
cookie, token and policy of its own (`loopback.StartApproval`), and get `403` here.

The Android app (`android/`) has more. They are for `web/shell/src/lib/android-host.ts` only, which makes the shell's `window.WorkFortAndroid` of them, with the same shape as in the Tauri app. There is no JavaScript interface behind it.

| Command | Arguments | Result |
|---|---|---|
| `android_state` | | the phone's state, as in `workfort:android-state` below, with `pendingCallbackUrl` and `pendingRoute`. The host sends events only after this question, so listen first |
| `android_open_custom_tab` | `url` (http or https) | `null`; for sign-in and hardware-key ceremonies |
| `android_sudo_open` | `view`: `list`, `device` or `jobs` | `null`; opens the native window |
| `android_hardware_key_open` | `id` | `null`; opens the native window |
| `android_hardware_key_status` | `id` | one word |
| `android_notification_preferences_set` | `preferences` | the new state |
| `android_notification_permission`, `android_battery_exemption` | | `null`; Android asks the user |
| `android_critical_dismiss` | `service`, `sourceId` | `null` |
| `android_sounds_set` | `service`, `sounds` | whether they were stored |
| `android_sound_mode` | `service`, `mode` | `null` |
| `android_sounds_retain` | `services` | `null` |
| `android_system_bars` | `dark` | `null` |
| `android_back_intercept` | `enabled` | `null` |

Without `start_oidc_login` in `capabilities`, the sign-in page has no manual form.

## Events

Native code dispatches these on `window` as a `CustomEvent`:

| Event | `detail` | When |
|---|---|---|
| `workfort:oidc-callback` | the callback URL | the system gave the app a `workfort://` callback |
| `workfort:signed-in` | `{ fort, error? }` | a sign-in that the host completed by itself ended (`Options.SignedIn`). `error` is a sentence |
| `workfort:open-route` | the route | the user clicked a notification |
| `workfort:hour-cycle` | `{ hourCycle, is24Hour }` | the system's clock format changed |
| `workfort://…`, `local://…` | as in the Tauri app | Desktop: the events of the parts above, such as `workfort://open-route`, `workfort://media-download`, `workfort://device-bridge-status` and `local://boot-progress` |
| `workfort:android-state` | `{ status, notificationPreferences, sudo, is24Hour, soundSources }` | Android: the app came back to the front, or a permission changed |
| `workfort:sudo-approvals` | `{ open, notices }` | Android: the number of open `sudo` requests changed |
| `workfort:android-back` | | Android: Back was pressed while `android_back_intercept` is on |

## Settings

A loopback host has a new origin at every launch, so `localStorage` starts empty each time. The shell therefore keeps its own settings in the host:

- It reads them once with `get_shell_preferences`, before it loads any module that uses one, so there is no flash of the defaults. After 3 seconds without an answer it starts with the defaults.
- It sends every change at once with `set_shell_preferences`. One request runs at a time. A failed one is tried again, and what is left is sent when the page goes away.
- Keys and values are opaque text to the host. It takes keys up to 512 bytes and values up to 256 KiB, and stores all changes of a request or none. The Go core keeps them in its database (`shell_preferences`).

This covers the colour scheme, theme, menu side, text zoom, clock format, sounds, notification schedule, last location, catalog address, an open ceremony's ID, and the local copy of `__WORKFORT_PREFERENCES__`. In Tauri and in the browser the same settings stay in `localStorage`.

In the shell's code, use `shellStorage` (`web/shell/src/lib/shell-storage.ts`), not `localStorage`. Service UIs should keep settings with [`__WORKFORT_PREFERENCES__`](./service-contract.md): on a loopback host, what they put in `localStorage` is gone after a restart.

**Clock format** (Settings > General) is `System`, `12-hour` or `24-hour`. `System` uses `hourCycle`. The other two override it everywhere, so no locale variable has to be set on Linux.

## Security

- Every service UI runs in the shell's page with the shell's rights, so it can use every command. **No command may approve, sign, or return a token, key or other secret.** Approvals and hardware keys stay in native windows that the page can't reach.
- The listener checks each request itself (`go/scope/internal/loopback`). Taking the token out of the page's object only keeps it from being picked up by accident.
- Settings are not for secrets.

## Not covered yet

The Go desktop app has the commands of the Tauri one, but no device bridge on macOS ([checklist](../plans/go-ga-parity-checklist.md)). The shell hides what isn't in `capabilities`; `window.__WORKFORT_PROVIDER_SIGNIN__` exists only with `start_provider_sign_in`. No service has hardware-key requests yet, so each one is refused on the desktop and on Android, as in the Tauri app.

## Changing it

Version 1 is meant to stay as it is while the hosts are compared. New commands, events and optional fields may be added without a new version: the shell checks `capabilities` and ignores fields it doesn't know. Anything else needs a new `version`.

- Shell: `web/shell/src/lib/host.ts`, `web/shell/src/lib/shell-storage.ts`
- Host: `go/scope/internal/host`, `go/scope/internal/loopback`
- Desktop: `go/scope/cmd/scope-desktop`, `go/scope/internal/webview`, `go/scope/internal/clock`; how it is locked down: `docs/plans/go-desktop-host-lockdown.md`
- Android: `android/`, `go/scope/internal/native/mobile.go`, `web/shell/src/lib/android-host.ts`
- Tests: `host.test.ts`, `android-host.test.ts`, `shell-storage.test.ts`, `e2e/loopback-host.spec.ts`, and `go/scope/internal/host/host_test.go`
