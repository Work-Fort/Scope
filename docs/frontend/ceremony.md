# Hardware-Key Ceremonies

Some actions need a person to confirm them with a hardware key, for example installing a credential on a node. Flow keeps the request (`workfort.flow.v1`, `ceremony.proto`), a delivery service runs the check on its own page, and the WorkFort application takes the person there and back.

```
Your page ──open(handoff)──> shell ──GET /v1/ceremonies/{id}──────> Flow
                               ├─GET /api/services (every time)───> Pylon: registered origin
                               └─opens the ceremony's page────────> browser (key, WebAuthn PRF)
                                                                      └─> delivery service ──> Flow
```

What the key produces stays on the ceremony's page. It never reaches the shell, where the services' interfaces run too.

## `window.__WORKFORT_CEREMONY__`

The shell sets it before any service UI loads, in the browser and in the desktop and Android apps.

```ts
// `handoff` as Flow sent it in CeremonyRequest.handoff
const { request_id, state } = await window.__WORKFORT_CEREMONY__.open(handoff);
```

- `open` shows the request over your page, which stays mounted. The person starts the browser from there.
- It resolves when the ceremony has ended or the person closed the dialog, with the name of the last `CeremonyState` seen (`CEREMONY_STATE_READY`). Closing cancels nothing. It rejects for a value that isn't a `CeremonyHandoff`.
- **The result is for your display only.** Every script in the page could forge it. Your service has to ask Flow, and only `CEREMONY_STATE_READY` there means that it was done.
- After a restart the promise is gone. The shell shows the request again; read its state from Flow.

`/ceremonies/{id}` is a route to a request, for example in a notification (`workfort://open?route=…` on Android). It opens the same dialog without leaving the open page.

## What the shell checks

Right before it opens the page, the shell reads the request from Flow and the registered origins from Pylon again (`GET /forts/{fort}/api/ceremony-origins`, which passes on `ServiceList.ceremony_origins` only). It opens `<origin>/.well-known/workfort/ceremony/<transaction_id>`, with nothing added, and refuses when:

- the request isn't `PENDING`, or the handoff differs from Flow's binding or from what your page passed on;
- the ID isn't `[A-Za-z0-9_-]+`;
- Pylon has no such origin, or has it with another revision;
- the origin isn't a plain `https://` origin with a host name, or `rp_id` isn't exactly that host name;
- the host is one that the shell knows as its own or a service's, on whatever port;
- on the web, the browser says that it has no WebAuthn PRF. There is no weaker check instead.

In the apps the shell runs on a local address and knows the fort's Pylon, sign-in and service hosts, but not the host of the fort's web shell. Pylon refuses to register that one.

## What counts as the state

Only Flow's answer to `GET /v1/ceremonies/{id}`. A link back, the window getting the focus, a `ceremony_status` frame and the deadline only make the shell ask again. Once a request has ended, no later answer changes it.

The shell keeps nothing but the ID (with its [settings](./host-bridge.md#settings)), so that the request is there again after the system ended the app.

Texts for `CeremonyErrorCode` are in `web/shell/src/lib/ceremony.ts`. Browsers report a cancellation, a timeout and often a wrong key alike, so the text for `CANCELLED` names all three. "Different key" is only shown for `WRONG_KEY`.

## Where the page opens

| Platform | Opens in |
|---|---|
| Web | A new tab without an opener or a referrer |
| Linux, macOS, Windows app | The system browser |
| Android app | A Chrome Custom Tab, or the default browser without Chrome |

## Verification on real devices

All five platforms are required for GA. The automated tests use stand-ins for the ceremony's page and the key, so **they are no evidence for any row**. A row passes only with a real run: start in WorkFort, confirm with the key, return to the same request. Safari on a Mac is no evidence for iOS.

| Platform | Auth surface | Transports to test | Happy path and return | Cancel | Stale callback | Recovery | Result |
|---|---|---|---|---|---|---|---|
| Linux app | System browser | USB-C | not run | not run | not run | not run | **GAP** |
| macOS app | System browser | USB-C | not run | not run | not run | not run | **GAP** |
| Windows app | System browser | USB-C | not run | not run | not run | not run | **GAP** |
| Android app | Chrome Custom Tab | NFC, USB-C | not run | not run | not run | not run, also process death and second key | **GAP** |
| iPhone | none: there is no iOS app | NFC, USB-C, Lightning | not run | not run | not run | not run | **GAP: missing client** |

Also to run on the web, Linux and Android: wrong key and timeout, a browser or key without PRF, a substituted origin or target, a changed registration, and a replay.
