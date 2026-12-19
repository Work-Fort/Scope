# Service Frontend Contract

A service frontend is a Module Federation remote. It must satisfy both a TypeScript export contract (consumed by the shell) and a Go HTTP contract (consumed by the shell's service tracker).

---

## TypeScript: `ServiceModule` interface

The shell loads each service via `loadRemote('{name}/index')` and validates the result. The remote's `index` entrypoint must export:

```ts
// web/shell/src/lib/remotes.ts
export interface ServiceModule {
  default: (props: { connected: boolean }) => any;
  manifest: { name: string; label: string; route: string; minWidth?: number };
  SidebarContent?: () => any;
  HeaderActions?: () => any;
}
```

`default` and `manifest` are required. `SidebarContent` and `HeaderActions` are optional slots rendered by the shell's layout.

### `connected` semantics

`connected` is derived from the shell's `ServiceTracker`, not from the remote itself.

- **HTTP-only service** (`WSPaths` empty): `connected` is `true` whenever the health probe returns 200, `false` when the service is unreachable.
- **WebSocket service** (`WSPaths` non-empty): `connected` starts `false` on discovery and becomes `true` only while at least one WS client is connected. The health probe does not affect `connected` for WS services. The tracker maintains a ref count via `OnConnect`/`OnDisconnect`.

### `manifest` must match the Go-side `Manifest`

`name`, `label`, and `route` must be identical to the values the Go binary declares in its `frontend.Manifest`. The shell reads those fields from the health probe; `ServiceModule.manifest` is used by the shell's routing and layout. A mismatch causes undefined behavior.

`minWidth` is TypeScript-only and has no Go equivalent.

---

## MF shared singletons

The shell declares the following shared modules in its `vite.config.ts`:

```ts
// web/shell/vite.config.ts
shared: {
  '@voidable/ui': { singleton: true, eager: true },
  '@workfort/auth': { singleton: true, eager: true },
}
```

Remotes declare `@voidable/ui` and `@workfort/auth` as shared with `import: false` (consume from the shell, do not bundle their own copy).

SolidJS is **not** shared (#workfort#1086): the shell runs Solid 2 (`solid-js` 2, `@solidjs/web`), and each remote bundles its own Solid runtime (1.x or 2.x) and other framework libraries. A remote must not declare `solid-js` as shared with `import: false`, since the shell provides no copy. Remotes mount into a host-provided element, so no reactive state crosses the boundary.

`@solidjs/router` is **not** shared. MF's dev-mode virtual module generator uses `require()` to detect named exports, which fails for ESM-only packages. Remotes receive routing context through props, not through a shared router instance.

---

## Go: `frontend.Manifest` and `frontend.Handler`

### Manifest struct

```go
// go/frontend/frontend.go
type Manifest struct {
    Name    string   `json:"name"`
    Label   string   `json:"label"`
    Route   string   `json:"route"`
    WSPaths []string `json:"ws_paths,omitempty"`
    NotificationSounds map[string]string `json:"notification_sounds,omitempty"`
}
```

`WSPaths` controls the `connected` semantics described above. An empty or omitted `WSPaths` marks the service as HTTP-only.

`NotificationSounds` declares the service's own notification sounds; see [Notification sounds](#notification-sounds).

### `Handler(fsys, manifest)`

```go
func Handler(fsys fs.FS, m Manifest) http.Handler
```

Mounts the following routes under `/ui/`:

| Route | Behavior |
|---|---|
| `GET /ui/health` | 200 + manifest JSON if `remoteEntry.js` exists; 503 + manifest JSON otherwise |
| `/ui/assets/*` | `Cache-Control: public, max-age=31536000, immutable` |
| `/ui/*` (everything else) | `Cache-Control: no-cache` |

`fsys` must be rooted at the Vite build output directory. Pass the result of `fs.Sub(embedFS, "web/dist")` or equivalent — `Handler` opens files relative to that root.

The `remoteEntry.js` existence check runs once when `Handler` is called at server startup. It does not re-check at request time. The health status is immutable for the lifetime of the process.

Both 200 and 503 responses include the full manifest JSON body. The tracker uses both status codes: 200 means the UI is built and available (`hasUI = true`), 503 means the service is reachable but the UI is not built (`hasUI = false`). The presence of `ws_paths` in either response determines whether `connected` is WS-driven.

---

## Shell rendering: `ServiceMount`

The shell renders each service through `ServiceMount`, which layers four behaviors:

1. **`ErrorBoundary`** — catches any error from `loadRemote` or the remote component itself and renders `<Unavailable>`.
2. **`Suspense`** — renders `<wf-skeleton width="100%" height="200px">` while the remote module is loading.
3. **Warning banner** — if the module has loaded but `connected` is `false`, renders a `<wf-banner variant="warning">` instead of the component. The banner message tells the user the service is starting up or temporarily unavailable and will update automatically.
4. **`<Dynamic>`** — once the module is loaded and `connected` is `true`, renders `mod().default` with `{ connected }` as props.

The condition for the warning banner is `!(mod() || props.connected)`: the banner shows only when both the module is absent and `connected` is false. Once the module has loaded, it is rendered regardless of `connected` — the component receives the live `connected` value as a prop and handles it internally.

## MFE → host route sync (last location)

The shell remembers each fort's last shallow location (service and top-level
view) and reopens it on the next launch, also after a crash
(`web/shell/src/lib/last-location.ts`; `last-location.json` in the Tauri app).
Micro-UIs take part without any host event or callback:

1. **Keep the URL current with the standard History API.** Write your shallow
   state under your mount path with `history.pushState` / `history.replaceState`:
   `/forts/<fort>/<service>/<path>?<query>#<hash>`, for example
   `/forts/home/chat?channel=scope`, `/forts/home/chat?view=feed`,
   `/forts/home/combine/repos/scope?tab=pulls` or `/forts/home/nexus#/vms`
   (hash routing). The shell observes these calls, `popstate` and
   `hashchange`.
2. **Follow `popstate`** for back/forward.
3. **Restore from `props.route`** on mount: it carries the full path, query
   and hash to open.

Rules:

- **Shallow only.** Put top-level views and selections in the URL (channel,
  tab, list view), not transient state (scroll position, drafts, open
  dialogs).
- **One-shot jumps are not persisted.** `seq`, `message_id`, `messageId` and
  `install` are stripped before saving, and the shell drops `seq`,
  `message_id` and `messageId` from the chat URL after delivering them, so a
  reload or restart never jumps to a message again. Shallow chat parameters
  (`channel`, `view`) stay in the URL.
- **Precedence on start:** an explicit `/forts/<fort>/…` URL, then a pending
  notification route (Android intent, desktop toast), then the saved location
  (if its service is still enabled, or it is `/status` / `/apps`), then the
  first enabled service.
- Signing out of a fort forgets its saved location.

## Notification sounds

A service can ship its own notification sounds. Scope plays them for the
service's notifications on the web, on desktop and on Android, and honours
the user's per-app choice (Settings → Notifications: **App sound**, **System
default** or **Muted**), mute, quiet hours and a per-app cooldown.

![Settings → Notifications, light theme](images/settings-notifications-light.png)
![Settings → Notifications, dark theme](images/settings-notifications-dark.png)

### Declaring sounds

Add `notification_sounds` to the `/ui/health` manifest
(`workfort.common.v1.ServiceManifest.notification_sounds`; Go:
`frontend.Manifest.NotificationSounds`). Pylon passes it through as
`workfort.pylon.v1.ServiceEntry.notification_sounds`.

```go
frontend.Manifest{
    Name: "flow", Label: "Flow", Route: "/flow",
    NotificationSounds: map[string]string{
        "default": "/ui/sounds/default.wav",
        "urgent":  "/ui/sounds/urgent.wav",
        "deploy":  "/ui/sounds/deploy.wav",
    },
}
```

Rules (Pylon and Scope both enforce them; anything outside them is dropped
and the system sound is used instead):

- At most **8** keys, each matching `^[a-z0-9_-]{1,32}$`. A map with more
  keys is dropped as a whole.
- Values are service-relative **`/ui/...`** paths of at most 256 bytes: no
  scheme or host, `//`, `.` or `..` segments, `\`, query, fragment,
  whitespace, control characters, percent-encoding or trailing `/`. Scope
  fetches them from `/forts/<fort>/api/<service><path>`, so serve them from
  your embedded UI build (`frontend.Handler` serves `/ui/*`).
- Audio: **16-bit PCM mono `.wav`**, at most **256 KiB** and **3 s**, sample
  rate 8–96 kHz. Scope checks the RIFF/WAVE header itself (no decoder) and
  fails closed to the system sound.
- Scope caches sounds per UI build (`ui_hash`, else `version`): ship a new
  build to change a sound.

### Choosing a sound per notification

Set `workfort.common.v1.Notification.sound` to one of your keys. Scope
resolves it with this fallback chain:

1. the explicit `sound`, if you declared that key;
2. the urgency key: `active` → `"urgent"`, `passive` → `"default"`;
3. `"default"`;
4. the system default sound.

On Android, each app gets two notification channels (active and passive)
that play the `"urgent"` (else `"default"`) and `"default"` sounds; the
channel ids are versioned by the sound's content hash, so changing a sound
replaces the channel instead of leaving stale entries in the system
settings. Muting an app in Scope gives it silent channels.

### Host bridge: `window.__WORKFORT_SOUNDS__`

Scope installs a frozen object before remotes mount:

```ts
window.__WORKFORT_SOUNDS__ = Object.freeze({
  handlesBackground: true,
  play(service: string, key?: string): Promise<boolean>,
});
```

- `handlesBackground: true` means Scope already plays the sound for every
  notification delivered through your `notification_path` stream (foreground
  and background). **Do not chime for those yourself.**
- For in-app events that are not notifications, call
  `play('<your service name>', '<key>')` instead of playing audio yourself. It
  applies the same per-app setting, mute / quiet hours and cooldown, so the
  user never hears two chimes. It resolves `true` when Scope took care of it
  (played, or deliberately silent) and `false` when you may fall back (for
  example the user chose **System default**, or no sound applies).
- When the bridge is missing (your UI running standalone, or an older
  Scope), fall back to your own Web Audio chime, and keep honouring
  `window.__WORKFORT_NOTIFICATIONS_MUTED__`.

```ts
async function chime(key: string) {
  const sounds = window.__WORKFORT_SOUNDS__;
  if (sounds) {
    if (await sounds.play('flow', key)) return;
  } else if (window.__WORKFORT_NOTIFICATIONS_MUTED__) {
    return;
  }
  playLocalChime(key); // your own Web Audio fallback
}
```

## Synced preferences: `window.__WORKFORT_PREFERENCES__`

Per-user UI preferences (panel widths, view modes, collapsed sections, ...)
that follow the user across desktop, web and mobile sessions. Scope installs a
frozen object before remotes mount:

```ts
window.__WORKFORT_PREFERENCES__ = Object.freeze({
  get<T = Record<string, unknown>>(namespace: string): T,
  patch(namespace: string, partial: Record<string, unknown>, options?: { immediate?: boolean }): Promise<void>,
  reset(namespace: string): Promise<void>,
  subscribe(namespace: string, cb: (value: Record<string, unknown>) => void): () => void,
});
```

- **Namespace:** one per app, usually your service name; it must match
  `^[a-z][a-z0-9-]{0,62}$`. The value is one JSON object of at most 16 KiB.
- **`get`** is synchronous: it reads a `localStorage` cache keyed by
  `(fort, namespace)`, so read it before your first render and lay out without
  a flash. It returns a copy (`{}` when unset or for an invalid namespace).
- **`patch`** applies an [RFC 7396](https://www.rfc-editor.org/rfc/rfc7396)
  JSON Merge Patch at once (`null` deletes a key, objects merge, arrays and
  scalars replace), notifies subscribers, then writes through to Hive
  (`PATCH /forts/{fort}/api/hive/v1/me/preferences/{ns}`) debounced by about
  400 ms. Pass `{ immediate: true }` at the end of a gesture (drag end) to send
  at once. Concurrent edits from another device are merged (`If-Match`, refetch
  and one retry on `412`). The promise resolves once the write settled and
  never rejects for network errors; it rejects a `TypeError` for an invalid
  namespace or patch and a `RangeError` when the value would exceed 16 KiB.
- **`reset`** clears the namespace locally and in Hive (`DELETE`).
- **`subscribe`** fires with the new value on every change: your own patches,
  changes from another device (picked up when the window regains focus or
  becomes visible, at most every 5 s, with `If-None-Match`), and fort
  switches (the cache is per fort). Returns an unsubscribe function.
- Hive is used only when it is discovered and connected in the active fort
  and the user is signed in; Scope hydrates every namespace with one
  `GET /forts/{fort}/api/hive/v1/me/preferences`. Without Hive (local mode,
  offline, or an older Hive answering `404`) preferences silently stay in
  `localStorage`; edits made offline are sent once Hive is reachable again.
- Keep preferences cosmetic: never store secrets or data the service itself
  owns.

```ts
const prefs = window.__WORKFORT_PREFERENCES__;
const initial = prefs?.get<{ sidebarWidth?: number }>('flow').sidebarWidth ?? 280;
const off = prefs?.subscribe('flow', (v) => setSidebarWidth((v.sidebarWidth as number) ?? 280));
function onDragEnd(width: number) {
  void prefs?.patch('flow', { sidebarWidth: width }, { immediate: true });
}
```

When the bridge is missing (your UI running standalone, or an older Scope),
fall back to your own `localStorage` key.

## Notification stream (`notification_path`)

A service that advertises `notification_path` in its `/ui/health` manifest
gets one WebSocket from Scope (the desktop app and `scope-server`) to
`<base_url><notification_path>`. Scope connects with
`Authorization: Bearer <token>`, and adds:

- `?since=<id>` and `Last-Event-ID: <id>`: the highest notification `id` it
  has seen from this service (the replay cursor, per service). Replay what
  came after it.
- `?ping_interval=60s&pong_timeout=150s`: keepalive hints.
- `?dismiss=true`: Scope wants `dismiss` frames.

Every frame is one JSON text message. Unknown `type`s are ignored.

### `workfort.common.v1.Notification` (no `type`)

```json
{
  "id": "1042",
  "channel": "ops",
  "channel_uuid": "3f1c0e9a-1b2c-4d5e-8f90-123456789abc",
  "title": "Deploy ready",
  "body": "flow v1.4.0 passed review",
  "urgency": "active",
  "route": "/flow/items/wi_123",
  "sound": "deploy",
  "sent_at": "2026-12-19T16:55:13Z"
}
```

- `id`: monotonic per service; it advances Scope's replay cursor. Replays
  of an already stored `id` are dropped.
- `channel` / `channel_uuid`: the source the notification belongs to. A
  later `dismiss` frame matches notifications by `channel_uuid` (else by
  `channel`), so set them if you will send `dismiss`.
- `urgency`: `active` or `passive` (default). `sound`: see
  [Notification sounds](#notification-sounds).

### `{"type":"dismiss"}` (`workfort.common.v1.NotificationDismissed`)

```json
{ "type": "dismiss", "channel": "ops", "channel_uuid": "3f1c…", "up_to_id": "1042" }
```

The user has seen everything in that channel up to `up_to_id` elsewhere:
Scope marks those notifications read in the bell. It does not move the
replay cursor.

### `{"type":"badge"}` (app badge)

```json
{ "type": "badge", "count": 3 }
```

The service's current number of open actions for the user (for Flow: work
items waiting on them). Send it **on connect** and **whenever the count
changes**; `0` clears it. `count` must be a non-negative integer; anything
else is ignored.

Scope shows it as a count on the app's tile in the 9-dot launcher (capped at
`99+`) and as a dot on the launcher button while any app has a count. It is
not a notification: it is never stored, never shown in the bell, never moves
the replay cursor, and the bell's **Mark all read** does not touch it. Scope
forgets a service's count when the service goes away or offline, and on
sign-out.

![9-dot launcher button with a badge, light theme](images/app-launcher-trigger-light.png)
![Launcher with Flow = 3, light theme](images/app-launcher-open-light.png)
![Launcher with Flow = 3, dark theme](images/app-launcher-open-dark.png)

Scope passes the counts on to its shell as
`{"type":"service_badges","data":{"flow":3}}` (on `/ws/shell` connect,
limited to the services the user can see) and
`{"type":"service_badge","data":{"service":"flow","count":3}}` (changes); the
desktop app uses the `get_service_badges` command and the
`workfort://service-badge` event.

### Keepalive

`{"type":"ping"}` / `{"type":"pong"}` in both directions (and WebSocket
ping/pong frames). Scope pings every 60 s and drops the connection after
150 s without any frame.
