# Authentication — Service Frontend Developer Guide

The shell signs the user in to each fort with OIDC, in the apps and in the browser. A service frontend (remote) never signs anyone in and never handles tokens.

## Calling your service

Build every request from the `apiBase` prop passed to `mount`. Scope's proxy adds `Authorization: Bearer <oidc-jwt>` for the signed-in user to HTTP requests and WebSocket upgrades. Your service must validate that token and enforce access itself. See [Proxy topology](./service-contract.md#proxy-topology).

## Who is signed in

The shell does not pass the user to remotes. Ask your own service, which knows the user from the token:

1. Add an endpoint to your service that returns the caller's identity.
2. Fetch it through `apiBase` when the remote mounts.
3. Fetch it again when `apiBase` changes, and drop the old answer: another fort can mean another user.

Sharkfin does this with its own `/api/v1/auth/session`:

```ts
const res = await fetch(`${apiBase}/api/v1/auth/session`, { credentials: 'same-origin' });
const username = res.ok ? (await res.json()).identity?.username : undefined;
```

The path and the response shape belong to your service; other services have their own.

## `@workfort/auth` is no longer shared

`@workfort/auth` is the email/password client from before per-fort OIDC. The shell never initialised it, so it never had a user, and the shell no longer provides it. A remote that imports it with `import: false` fails to mount.

To migrate a remote that still uses it:

1. Get the user from your own service, as above.
2. Remove every `@workfort/auth` import, the `shared` entry in `vite.config.ts`, and the dependency.

Sharkfin's UI needs `v0.132.1` or later: earlier releases import `@workfort/auth` and don't mount in this shell. Update the fort's Sharkfin before the desktop or Android app. Local WorkFort pins a compatible release, but keeps the old one until the user clicks **Update containers**. Until then the shell shows Chat as unavailable.
