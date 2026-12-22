# Authentication — Service Frontend Developer Guide

The shell signs the user in to each fort with OIDC. A service frontend (remote) never signs anyone in and never handles tokens.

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

## `@workfort/auth` is deprecated

`@workfort/auth` is the email/password client from before per-fort OIDC. The shell never initialises it, so `getAuthClient().getUser()` (and any `useAuth()` built on it) always gives `null`, and `change` never fires.

Don't add it to a remote. To migrate an existing one:

1. Get the user from your own service, as above.
2. Remove every `@workfort/auth` import, the `shared` entry in `vite.config.ts`, and the dependency.

The shell still shares the package because a remote that imports it with `import: false` fails to mount when the host doesn't provide it. Remotes on 2026-12-22:

| Remote | Uses `@workfort/auth` | Without the shell's copy |
|---|---|---|
| Sharkfin | Imports `getAuthClient` (`web/src/lib/hooks.ts`) | Fails to mount |
| Nexus | Only a `shared` entry in its Vite config | Works |
| Flow, Hive, Combine | No | Not affected |

The shell can drop it once Sharkfin no longer imports it and every fort runs that Sharkfin release or later. A desktop or Android shell can be newer than the Sharkfin it connects to, so a Sharkfin release alone is not enough.
