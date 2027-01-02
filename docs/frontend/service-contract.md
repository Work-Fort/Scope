# Service Frontend Contract

A service frontend is a Module Federation remote. It must satisfy a TypeScript export contract (consumed by the shell) and an HTTP contract (`GET /ui/health`, consumed by Pylon and Scope's service discovery).

This page covers Scope's side of the contract. The public, cross-service version is at [docs.workfort.dev/service-contract](https://docs.workfort.dev/service-contract).

---

## TypeScript: `ServiceModule` interface

The shell registers `/forts/{fort}/api/{name}/ui/remoteEntry.js?v={ui_hash || version}` as an ES module remote, loads it with `loadRemote('{name}/index')` and validates the result. The remote must expose `./index` with these named exports:

```ts
// web/shell/src/lib/remotes.ts (props named MountProps here for readability)
export interface MountProps {
  fort?: string;
  apiBase?: string;
  connected: boolean;
  route?: string;
}

export interface ServiceManifest {
  name: string;
  label: string;
  route: string;
  display: 'nav' | 'menu';
}

export interface ServiceModule {
  mount(el: HTMLElement, props: MountProps): void;
  unmount(el: HTMLElement): void;
  manifest: ServiceManifest;
  mountSidebar?(el: HTMLElement): void;
  unmountSidebar?(el: HTMLElement): void;
}
```

`mount`, `unmount` and `manifest` are required: the shell rejects a module that lacks any of them and shows the service as unavailable. `mountSidebar` and `unmountSidebar` are optional, and the shell uses them only when both are exported. There is no `default` component export.

The contract is framework-agnostic. Render into `el` with any framework (Solid, React, Vue, Svelte, Lit, ...) or plain DOM code, and release everything in `unmount(el)`:

```ts
const roots = new WeakMap<HTMLElement, () => void>();

export const manifest = { name: 'flow', label: 'Flow', route: '/flow', display: 'nav' };

export function mount(el: HTMLElement, props: MountProps) {
  roots.set(el, mountApp(el, props)); // mountApp returns a dispose function
}

export function unmount(el: HTMLElement) {
  roots.get(el)?.();
  roots.delete(el);
}
```

### Mount props

| Prop | Value |
|---|---|
| `fort` | Key of the fort that is shown. The user may call it something else |
| `apiBase` | `/forts/{fort}/api/{name}`: the base for all your HTTP and WebSocket requests (see [Proxy topology](#proxy-topology)) |
| `connected` | Whether the service was reachable when the remote mounted |
| `route` | Full path, query and hash to open, for example `/forts/home/chat?channel=scope` |

Props are a snapshot taken at mount. Service polls and in-app navigation neither remount the remote nor update its props.

### `connected` semantics

`connected` comes from service discovery, not from the remote. It is `true` when the last `/ui/health` probe found the service healthy (`200` or `267`), also for services with `ws_paths`. Because it is not updated after mount, track the state of your own requests and WebSockets inside the remote.

### `manifest` must match the health manifest

`name`, `label`, `route` and `display` must be identical to the values the service returns from `GET /ui/health`. Scope builds its navigation from the health manifest and uses `ServiceModule.manifest.route` to deliver deep links, so a mismatch breaks them.

---

## MF shared singletons

`@voidable/ui` is the public shared singleton. If your remote uses Voidable web components, consume the shell's copy:

```ts
// your remote's vite.config.ts
federation({
  name: 'myservice',
  filename: 'remoteEntry.js',
  exposes: { './index': './src/index.ts' },
  shared: {
    '@voidable/ui': { singleton: true, import: false },
  },
})
```

`import: false` keeps a second copy, and so duplicate custom-element registration, out of your bundle. Omit the entry if you don't use Voidable components.

The shell no longer shares `@workfort/auth`: a remote that imports it with `import: false` fails to mount. Scope's proxy authenticates requests made through `apiBase`; to show who is signed in, ask your own service (see [Authentication](./auth.md)).

SolidJS is **not** shared (#workfort#1086): the shell runs Solid 2 (`solid-js` 2, `@solidjs/web`), and each remote bundles its own Solid runtime (1.x or 2.x) or other framework libraries. A remote must not declare `solid-js` as shared with `import: false`, since the shell provides no copy. Remotes mount into a host-provided element, so no reactive state crosses the boundary.

`@solidjs/router` is **not** shared. MF's dev-mode virtual module generator uses `require()` to detect named exports, which fails for ESM-only packages. Remotes receive routing context through props, not through a shared router instance.

---

## HTTP: `GET /ui/health`

Return a `workfort.common.v1.ServiceManifest` as snake_case ProtoJSON. The status code says whether the binary ships a UI:

| Status | Meaning | Result |
|---|---|---|
| `200` | Healthy, `remoteEntry.js` is built | `connected: true`, `ui: true` |
| `267` | Healthy, API-only (no UI built) | `connected: true`, `ui: false` |
| Anything else, or a network error | Unhealthy or unreachable | `connected: false`, `ui: false` |

Do not return `503` for a healthy API-only service: Pylon's prober rejects it and drops the manifest.

**The probe must be unauthenticated.** Pylon sends no bearer token or client certificate. If the service sits behind forward-auth or mTLS, either exempt `/ui/health` or register an internal `probe_url` that Pylon can reach without authentication. A redirect to a login page fails manifest decoding. Keep the `probe_url` path ending in `/ui/health`; a custom health path forces `ui: false`.

`admin_only` in the manifest is **UI-advisory only**; see [Proxy topology](#proxy-topology).

### Entity prefixes and icon

| Field | Value | Use |
|---|---|---|
| `entity_prefixes` | At most 32 distinct prefixes, each `^[a-z][a-z0-9]{0,30}_$` | Scope asks the service's `POST /v1/refs` about IDs with these prefixes |
| `icon` | A symbolic key, never markup or a URL | The service's icon in the 9-dot menu |

- Scope knows no service's prefixes, icon or slash commands by itself: a service that declares none has none.
- Only fort-wide services may claim a prefix. When two claim the same one, Scope asks neither, also while one of them is disconnected.
- Icon keys Scope knows: `gauge`, `git-branch`, `hexagon`, `mail`, `message-circle`, `network`, `package`, `rocket`, `server`, `shield`, `workflow`. Any other key, or none, shows the generic grid.

### Slash commands

A service lists its commands at `commands_path` as a `workfort.common.v1.SlashCommandManifest`, version 1. The rules for every field are in Proto's `command.proto`; Scope skips a command that breaks them.

**Completions.** With `completions_endpoint` on a command, Scope sends `GET {completions_endpoint}?q=…&limit=…` as the signed-in user while they type, and expects a `SlashCommandCompletionsResponse`. When the user runs a `navigate` command without selecting a suggestion, Scope asks again with `limit=1` and opens that item. Put an exact match first, and answer no items when nothing fits: Scope then opens nothing.

**Meters.** A `markdown` command's endpoint may add a `summary` to its answer. Scope checks it and passes it to the app that shows the result. When any part is invalid, only `body` is shown, so `body` must say the same.

### Go helper: `frontend.Manifest` and `frontend.Handler`

```go
// go/frontend/frontend.go
type Manifest struct {
    Name    string   `json:"name"`
    Label   string   `json:"label"`
    Route   string   `json:"route"`
    WSPaths []string `json:"ws_paths,omitempty"`
    NotificationSounds map[string]string `json:"notification_sounds,omitempty"`
}

func Handler(fsys fs.FS, m Manifest) http.Handler
```

The struct carries only these fields. A service that needs others (`display`, `admin_only`, `version`, `ui_hash`, `notification_path`, ...) must serve its own `ServiceManifest`.

`WSPaths` lists the service's WebSocket subpaths. `NotificationSounds` declares its notification sounds; see [Notification sounds](#notification-sounds).

`Handler` mounts these routes under `/ui/`:

| Route | Behavior |
|---|---|
| `GET /ui/health` | `200` + manifest if `remoteEntry.js` exists; otherwise see the warning below |
| `/ui/assets/*` | `Cache-Control: public, max-age=31536000, immutable` |
| `/ui/*` (everything else) | `Cache-Control: no-cache` |

> **Known gap:** without `remoteEntry.js`, `frontend.Handler` still answers the legacy `503` instead of `267`, so Pylon drops the service. Until the helper is updated, API-only builds must serve `GET /ui/health` themselves and return `267`.

`fsys` must be rooted at the Vite build output directory. Pass the result of `fs.Sub(embedFS, "web/dist")` or equivalent; `Handler` opens files relative to that root.

The `remoteEntry.js` check runs once, when `Handler` is called at server startup, so the health status does not change for the lifetime of the process.

---

## Proxy topology

Pylon is **discovery and registry only**: it probes `/ui/health` and lists services. It does not proxy service API or WebSocket traffic. Scope does, directly to each service's registered `url` (`base_url` in Pylon's service list):

```text
Web:              remote -> scope-server (BFF)     -> service url
Desktop/Android:  remote -> loopback host (Go)     -> service url
Discovery:        Pylon  -> probe_url (or url)/ui/health
```

- `/forts/{fort}/api/{name}/*` (HTTP and WebSocket) maps to `{url}/*`. Always build requests from `props.apiBase`.
- Scope adds `Authorization: Bearer <oidc-jwt>` for the signed-in user to HTTP requests and WebSocket upgrades. Never put tokens in query strings. Signed media URLs (`/media/...?exp&sig`) are the exception: they are forwarded without a token.
- A page may show signed media in an `<iframe>`. Of the browser's `Sec-` headers, those requests keep `Sec-Fetch-Dest` (`iframe`, `document`, …), so
  you can answer a frame and a page of its own differently. Send `Content-Security-Policy` with `sandbox` or `sandbox allow-scripts`, never with
  `allow-same-origin`: the apps refuse a frame without a sandbox or with that word, and add a sandbox of their own, in which scripts run in a frame only.
- **Live Design previews.** A page shows a running web server in an `<iframe>` with one call that works the same in a browser and in the apps:
  `POST /forts/{fort}/api/previews` with `{"preview_ref": "…"}` answers `201` with `preview_id`, `origin`, `launch_url` and `expires_at`. Set the frame's
  `src` to `launch_url` at once: it works a single time and is a secret, so never store or log it. `DELETE /forts/{fort}/api/previews/{preview_id}` ends the preview
  and its connections. Pylon's refusals (`403`, `404`, `409`) come through as they are.
  - In a browser the origin is Pylon's, and Scope sends the `parent_origin` itself. The page's `frame-src` has the `preview_origin_pattern` of its fort, and no other host.
  - In the apps the origin is a second loopback server that reads the preview through Pylon. It shows one preview at a time: a new one ends the one before.
  - If the frame can't open, it sends the page `{"type": "workfort.preview.failed", "code": "…"}`, with `cookie_dropped`, `ticket_invalid` or `session_expired`.
  - Previews can't use service workers, open windows or leave the frame, and can't be cross-origin isolated, so they have no `SharedArrayBuffer`.
- `scope-server` opens a WebSocket only for its own page: it answers 403 to an upgrade whose `Origin` is missing or another one.
- `url` must be reachable from the Scope web server and from every desktop and Android client. `probe_url` only needs to be reachable from Pylon.
- **Services enforce access themselves.** Validate the OIDC JWT and check roles or groups on every HTTP and WebSocket route. `admin_only` only hides the service from non-admins in Scope's UI; it does not block requests.
- **Long-lived streams need a keepalive.** Scope closes a response after 90 s without data. Send something at least every 15 s, for example an SSE comment (`: keepalive`), and have the client reconnect.

### Which UIs load into the shell

The shell loads a `remoteEntry.js` only for a service that Pylon's own `GET /api/services` lists without a `project_id` (`from_pylon: true` in Scope's service list, which Scope's backend sets and a service can't). On a fort with `local: true`, the services of Scope's own configuration load too. For any other service the shell fetches no code and shows a notice.

### Hosted services

Pylon also lists the services that Hive projects host, each with the `project_id` it belongs to, and only to callers who can access that project. Scope asks with the caller's own token and makes no access decision itself.

- They appear under their project in the 9-dot menu (a few, with a search) and in App Store > Hosted services (all of them, a page at a time), not as app tiles.
- Their UI never loads into the shell's page, where it would run with the user's session. The shell goes by `project_id` in Pylon's list, and neither proxy forwards requests to them.
- They open outside WorkFort, on their own address: in a new browser tab, or in the system browser from the desktop and Android apps. Pylon's `route_id` on the entry says that this user may open the service now; an entry without one is shown as not available in WorkFort yet. A click sends `{"route_id": …}` to Pylon's `POST /api/apps/launch`, and the shell opens the answer's single-use `launch_url` after checking that it is on the fort's domain for apps. The tab gets no opener, referrer, cookie or token of WorkFort.
- Only a click in WorkFort starts a launch. The address of a hosted service (`/forts/{fort}{route}`) shows a button. `scope-server` answers 403 to a launch request that didn't come from its own page (`Sec-Fetch-Site`, or a body that isn't declared as JSON).
- `commands_path` and `entity_prefixes` are ignored for them, and Scope shows no message when one stops: there can be hundreds.
- scope-server's shared list and its `services_changed` push hold only fort-wide services (`fort_wide: true`). A browser sees changes to hosted services at its next service poll. scope-server opens no notification stream for them.

---

## WebAuthn / YubiKey step-up

Do not call `navigator.credentials` inside a remote. Remotes run on Scope's origin, not the service's, so they cannot satisfy the service's WebAuthn RP ID:

| Host | Document origin |
|---|---|
| Web | Scope's own HTTPS origin |
| Desktop, Android | a loopback origin that changes at every launch |

For an action that Flow tracks as a ceremony, use [`window.__WORKFORT_CEREMONY__`](./ceremony.md).

For a service's own step-up, run the ceremony out-of-band in the system browser. This works on every platform:

1. The remote opens the service's own HTTPS unlock page from a user gesture (a click handler, so browsers don't block the pop-up):

   ```ts
   window.open(unlockUrl, '_blank');
   ```

2. On the web this opens a new tab. On desktop and Android, Scope hands the URL to the system browser, where the security key works against the service's real RP ID.
3. The service records the time-limited grant for the user on its backend.
4. The remote sees the grant through its normal API (`props.apiBase`), for example by refetching when the window regains focus.

`unlockUrl` must be an absolute URL on the service's own domain, not a path under `apiBase`. Don't rely on the return value of `window.open` or on `postMessage` from the unlock page: in the apps no window handle is returned, and the page runs in a different browser.

---

## Shell rendering: `ServiceMount`

The shell renders each service through `ServiceMount` (`web/shell/src/components/service-mount.tsx`):

1. **Loading:** shows a `<void-skeleton>` while the remote module loads.
2. **Error:** shows `<Unavailable>` if the module fails to load or lacks a required export.
3. **Mount:** calls `mount(el, props)` once per service, with `el` a host-provided `<div>`.
4. **Unmount:** calls `unmount(el)` when the user switches to another service or leaves the page.

A service with `ui: false` is never mounted; the shell shows `<Unavailable>` for it.

## MFE → host route sync (last location)

The shell remembers each fort's last shallow location (service and top-level
view) and reopens it on the next launch, also after a crash
(`web/shell/src/lib/last-location.ts`; `last-location.json` in the desktop app).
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
  (`channel`, `view`) stay in the URL. A chat permalink path
  (`/forts/<fort>/chat/c/<channel>/<seq>`) is handed to the micro-UI as
  `/forts/<fort>/chat?channel=<channel>&seq=<seq>` and follows the same rule.
- **Precedence on start:** an explicit `/forts/<fort>/…` URL, then a pending
  notification route (Android intent, desktop toast), then the saved location
  (if its service is still enabled, or it is `/status`, `/storage` or `/apps`), then the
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
2. the urgency key: `critical` → `"critical"`, then `"urgent"`; `active` →
   `"urgent"`; `passive` → `"default"`;
3. `"default"`;
4. the system default sound.

On Android, each app gets a notification channel per urgency (critical,
active and passive) that plays the sound of that chain; a critical
notification without an app sound uses the shared "Critical alerts"
channel (`workfort_critical_v2`), which has a sound of its own. The
channel ids are versioned by the sound's content hash, so changing a sound
replaces the channel instead of leaving stale entries in the system
settings. A notification with an explicit `sound` that differs from its
urgency's sound gets a channel of its own, created the first time that sound
is used. Muting an app in Scope gives it silent channels.

### Host bridge: `window.__WORKFORT_SOUNDS__`

Scope installs a frozen object before remotes mount:

```ts
window.__WORKFORT_SOUNDS__ = Object.freeze({
  handlesBackground: true,
  play(service: string, key?: string): Promise<boolean>,
  isMuted(service: string): boolean,
  setMuted(service: string, muted: boolean): void,
  onMutedChange(service: string, cb: (muted: boolean) => void): () => void,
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

#### Your app's own mute

`isMuted`, `setMuted` and `onMutedChange` read, set and follow the **Muted**
choice your app has in Settings → Notifications, so a speaker button in your UI
and Settings stay the same switch:

- **`isMuted`** is synchronous.
- **`setMuted`** applies and persists at once, on this device. Unmuting
  restores the sound the user had before (**App sound** or **System default**),
  also after a reload.
- **`onMutedChange`** calls `cb` only when the value changes, from Settings or
  from `setMuted` (yours included). It does not call `cb` with the current
  value: read `isMuted` first. Call the returned function when you unmount.
- Pass your own service name. The mute is strictly per app: it never changes
  another app. The name must be exactly the one your service is discovered under.
- Muting silences the sound; notifications still appear.
- The global mute and quiet hours are separate: `isMuted` does not include
  them. Read `window.__WORKFORT_NOTIFICATIONS_MUTED__` for those.

An older Scope has the bridge without these functions, so check for them:

```ts
const sounds = window.__WORKFORT_SOUNDS__;
if (!sounds || typeof sounds.setMuted !== 'function') {
  // Standalone or an older Scope: keep your own mute, for your own sounds only.
} else {
  render(sounds.isMuted('flow'));
  const stop = sounds.onMutedChange('flow', render);
  button.onclick = () => sounds.setMuted('flow', !sounds.isMuted('flow'));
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
- **`get`** is synchronous: it reads a local cache keyed by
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
  the local cache; edits made offline are sent once Hive is reachable again.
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
use your defaults and keep changes in memory. Don't fall back to `localStorage` or other
browser storage: WorkFort keeps nothing there, and in an app on a
[loopback host](./host-bridge.md#settings) it is empty after every restart.

## Unsent items: `window.__WORKFORT_OUTBOX__`

Keeps what the user sent while offline on this device, until your service has it. It survives a restart of the app and an expired session. **Only the desktop and Android apps have it.** In a browser it is missing: keep unsent items in memory, tell the user, and don't use browser storage instead.

```ts
window.__WORKFORT_OUTBOX__?: {
  version: 1,
  open(service: string): Promise<{
    signal: AbortSignal,
    items(): Promise<{ id: string, payload: unknown, created_at: string }[]>, // oldest first
    put(id: string, payload: unknown): Promise<void>,
    remove(id: string): Promise<void>,
  }>,
};
```

- **`service`** is your service's name (`^[a-z][a-z0-9-]{0,62}$`). It keeps your items apart from other services', but doesn't hide them: all service UIs share one page. Never store a token or another secret.
- **Whose items they are** is the app's decision: those of the signed-in user of the open fort. You don't pass a user, and never see another account's items.
- **`put`** resolves once the item is on the disk. Only then tell the user that it is waiting. `id` is your idempotency key, 1 to 128 visible ASCII characters: send it with every attempt, so that your service takes the item once even if its answer got lost. Repeating a `put` is safe.
- **`remove`** it when your service confirmed it, and not before.
- **Sending:** call `items()` right before, and pass `signal` to your requests. It aborts when the user deleted the items or changed the account.
- **Errors** have a `code`: `full` or `too_large` (64 KiB for an item, 500 items and 4 MiB for a service in a fort; nothing was stored, so leave the text where the user typed it), `stale` (stop sending and call `open` again), `signed_out`, or `conflict` (this `id` has another payload).
- Scope asks the user before it deletes waiting items on sign-out, on removing the fort and when another account signs in.

```ts
const outbox = await window.__WORKFORT_OUTBOX__?.open('sharkfin');
await outbox?.put(message.id, message);
for (const { id, payload } of (await outbox?.items()) ?? []) {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify(payload), signal: outbox!.signal });
  if (res.ok) await outbox!.remove(id);
}
```

## Notification stream (`notification_path`)

A service that advertises `notification_path` in its `/ui/health` manifest
gets one WebSocket from Scope (the desktop app and `scope-server`) to
`<base_url><notification_path>`. Scope connects with
`Authorization: Bearer <token>`. `scope-server` opens one per signed-in user
with the shell open, always with that user's own token, and closes it when the
user leaves or their session ends. Only services that Pylon lists get one. Send
only what is meant for the user of the token; answer `401` when you refuse it.
Scope adds:

- `?since=<id>` and `Last-Event-ID: <id>`: the highest notification `id` it
  has seen from this service (the replay cursor, per service). Replay what
  came after it.
- `?ping_interval=60s&pong_timeout=150s`: keepalive hints.
- `?delay=45s` (Android, and Sharkfin's stream on desktop): hold
  notifications back this long, in case the user reads them elsewhere.
  `critical` ones skip the delay. Scope moves the replay cursor past a
  `critical` one only once a later non-critical notification arrived, or you
  answered a ping sent after the delay. Until then a reconnect asks for it
  again, along with those it overtook; Scope does not alert for it twice.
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
- `urgency`: `passive` (default), `active` or `critical`. Any other value is
  shown as `active`. `sound`: see [Notification sounds](#notification-sounds).

`critical` is for what a person must see soon. Such a notification:

- stays on screen (in-app alert, pinned desktop toast, Android tray) and
  unread until the user opens or dismisses it, or your `dismiss` frame says it
  was read elsewhere. "Mark all read" and opening the bell leave it unread;
- alerts again every 90 seconds until then. The user changes the interval in
  Settings → Notifications (steps of 30 seconds, 0 is off);
- comes through quiet hours. The global mute silences it, unless the user
  turned on **Allow critical alerts while muted**.

![A critical alert over an app, light theme](images/critical-alert-light.png)
![A critical alert over an app, dark theme](images/critical-alert-dark.png)
![Critical alert settings on Android, light theme](images/critical-settings-light.png)
![Critical alert settings on Android, dark theme](images/critical-settings-dark.png)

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

Which items count is the service's decision. For Flow the user picks how soon
an item must be due in Flow's own settings (**Count items due within**);
Flow stores it (`badge_due_within` on `GET`/`PATCH /v1/me/preferences`) and
sends the badge again.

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

## Calls Scope makes

Scope reads and writes bodies with the generated Proto types: `internal/wire` in Go, `lib/wire.ts` in the shell. [`docs/service-calls.json`](../service-calls.json) lists every call and every BFF route with its types. CI (`mise run check:service-calls`) fails on a call that isn't listed.

For a new call:

1. Use the Proto type. If Proto has none, ask the owning service and Proto for one first.
2. Add the line the check prints to `calls`, with `types` (`Name`, or `Name@path` when another file decodes it), or `none` and why when it carries no WorkFort JSON.

`gaps` names the calls that still wait for a type. Remove a gap when its type arrives.
