# Local Mode: Single-Host WorkFort — Design Spec

**Status:** Draft for review (2026-12-14)
**Decisions:** #vulture#4235 (Kaz). Vulture stays retired, and single-host WorkFort becomes a running mode of Scope.
**Naming:** "Scope" is the internal code name. In all user-facing text (UI copy, package names, docs) this is
**"the WorkFort application"**, and this mode is **"Local WorkFort"**.

## Goal

From a fresh desktop install (macOS and Windows first, Linux too), one button ("Initialize a local WorkFort
cluster") brings up the real WorkFort constellation (Pylon, Sharkfin, Hive, Flow, Combine) as small containers on the
user's Docker or Podman, signs the user in, and lets Flow run Adjutant agents locally. The local and cluster setups
share the same services, APIs and auth code paths. The differences are scale, plain HTTP instead of TLS, and Docker
in place of Nexus.

## Non-goals

- No mTLS, internal CA, or TLS anywhere in local mode. Everything stays on the container network or `127.0.0.1`.
- No Nexus, Firecracker, or btrfs. No multi-host, and no exposure beyond loopback.
- No Vulture code reuse.

## Architecture

```
┌────────────── WorkFort application (Scope / Tauri) ──────────────┐
│ shell UI ── Rust proxy (existing) ── local-mode orchestrator (new)│
└───────┬───────────────────────────────────────────┬──────────────┘
        │ HTTP via 127.0.0.1:<published ports>       │ Docker Engine API
        ▼                                            ▼ (Docker / Podman socket)
┌──────────────── bridge network `workfort-local` ────────────────┐
│ pylon  sharkfin  hive  flow  combine     adjutant-<wi> (by Flow) │
│ (one container each, named volume each)                          │
└──────────────────────────────────────────────────────────────────┘
```

### Orchestrator (new Rust module, `src-tauri/src/local/`)

- Talks the **Docker Engine API** directly via `bollard`, not the Compose CLI. Podman serves the same API through
  its compatible socket, so one code path covers Docker Desktop, OrbStack, Colima, Podman Desktop and native Linux.
- **Preflight:** find a socket (`DOCKER_HOST`, the platform default, the Podman machine socket). Check the API
  version, architecture (images must be multi-arch `amd64` + `arm64` for Apple Silicon), free ports, and disk
  space. If nothing is found, show install guidance with links. Never install a runtime silently.
- **Stack manifest:** each app release embeds `local-stack.json`, listing every service image **pinned by digest**,
  with its env, volumes and ports. Upgrading means a new app release: pull the new digests and recreate the
  containers while keeping the volumes. Each service runs its own migrations on start.
- **Lifecycle commands** (Tauri): `local_preflight`, `local_init`, `local_start`, `local_stop`, `local_status`,
  `local_logs(service)`, `local_reset` (destructive and confirmed: deletes the volumes and rotates every key).
- **Default on app quit:** the containers **keep running**, so agents keep working. A setting
  "Stop Local WorkFort when the app quits" changes that.
- **Resource labels:** every container, volume and the network carry the label `dev.workfort.local=1` plus a
  `workfort-` name prefix, so status and reset only ever touch our own resources.

### Network and ports

- Network: user-defined bridge `workfort-local`. Each container's alias is its service name (`pylon`, `sharkfin`,
  `hive`, `flow`, `combine`), and services reach each other at `http://<name>:<port>`.
- Each service listens on `0.0.0.0` inside its container. **Published ports bind to `127.0.0.1` only.** Scope's
  proxy reaches services through those published ports, because it already connects directly to each service's
  `base_url` (see `pylon-integration-design.md`).
- Proposed host port block: `127.0.0.1:16180–16189`, one port per service. If a port is busy, preflight picks
  another free block and records the choice in the fort entry. Port 16199 stays reserved for the OIDC loopback
  callback.

### Fort integration

Successful init writes a normal fort entry (`tauri-fort-config-design.md`) with one new field:

```json
{ "name": "local", "local": false, "pylon": "http://127.0.0.1:16180", "managed": "local" }
```

`managed: "local"` tells the UI to show start/stop/status/logs/reset controls and to have the orchestrator start the
stack (if it's down) before the fort is activated. Discovery uses the existing Pylon path, and Pylon's
`/api/services` returns `base_url`s on `127.0.0.1` published ports.

### UI

A third option on the fort setup screen, **"This computer (Local WorkFort)"**, next to Direct and Pylon. The flow:
preflight checklist → "Initialize a local WorkFort cluster" → progress (pull, create, start, health) → automatic
sign-in → fort is active. Generic pieces such as the step checklist, the progress log and the container-status row
should be built as reusable `@voidable` components.

## Auth

### Humans: Pylon `--local-auth` (owned by @pylon)

Pylon runs a minimal OIDC provider with discovery, JWKS, authorize (PKCE) and token endpoints. It has exactly one
local user, created at init, and logs that user in automatically with no password prompt. Scope reuses its existing
`OidcConfig` flow: `issuer_url` = the local Pylon, the redirect goes to `http://127.0.0.1:16199/auth/callback`
(Phase 1 listener), and `client_id = workfort-app`.

**Issuer vs JWKS URL (the key constraint).** The token's `iss` must be the URL the *browser and Scope* use, which
is `http://127.0.0.1:16180`. Services in other containers can't reach that address (inside a container, `127.0.0.1`
is the container itself). So:

- `iss` = `http://127.0.0.1:<pylon published port>`. Every service's validator is configured with this
  **expected issuer**.
- Services fetch keys from **`http://pylon:<port>/.well-known/jwks.json`** on the container network, using a
  **separate JWKS-URL setting**, and skip OIDC discovery against the issuer.
- `aud` = `workfort-local`. Every service accepts that audience in local mode.
- **Dependency:** each service's JWT validator must support the pair *expected issuer* + *explicit JWKS URL*. Each
  service lead should confirm or add this. It's small, and it avoids DNS tricks like `*.localhost` aliases, which
  behave differently across Go, musl and browsers.

Bind scope (answering #workfort#4240): the issuer listens on the container network, and its port is published to
the host only on `127.0.0.1`. No TLS.

**Signing key:** stored on Pylon's named volume `workfort-pylon-data`. It is generated at init and rotated **only**
by `local_reset` (re-initialize).

### Agents and CLIs: static keys

Use the existing scoped keys (`sfk_` / `hvk_` / `flk_` / `cbk_`) over plain HTTP on `workfort-local`.

### Bootstrap contract (answering #workfort#4240)

1. The orchestrator creates the volumes and network, then runs a **one-shot** `pylon local-init` container with
   `--seed-out /seed/seed.json` on a temporary `workfort-seed` volume. Pylon generates:
   - its signing key (written into its own data volume),
   - the local user record (from OS user name and display name, passed as flags by Scope),
   - one admin static key per service, plus the Flow→agent keys Flow needs to mint agent identities.
2. On first start, each service container mounts **only its own section** of the seed file (read-only) and imports
   it through its **Decision 0047 DB-backed config/permissions import path**, so there's no second, file-based
   config path. Services that don't have 0047 yet are blockers for local mode.
3. The orchestrator reads the seed once, stores what Scope itself needs (only the local fort session config) in
   app data with `0600` permissions, then **deletes the `workfort-seed` volume**. Keys never show up in UI text or
   logs.

## Agents: Flow Docker/Podman `RuntimeDriver` (owned by @flow)

- A new driver behind Flow's existing `RuntimeDriver` boundary. It creates `adjutant-<work item>` containers on
  `workfort-local` and injects the service URLs (`http://sharkfin:…` and so on) plus that agent's static keys as
  files on a tmpfs, never as env vars visible in `docker inspect`.
- **Workspaces:** each agent gets its own named volume, cloned from local Combine over the network. Host-folder bind
  mounts are an optional later step (they cause UID and filesystem trouble on macOS and Windows).
- **Socket access:** v1 mounts the Docker/Podman socket into the Flow container. That's root-equivalent *inside
  the user's own container VM*, which is acceptable for a single-user local install. The Flow lead should confirm;
  the alternative is Scope's orchestrator exposing a narrow "run agent container" API to Flow.
- Model credentials (e.g. Claude) are entered in Scope, stored in the OS keychain, and handed to Flow as a secret
  for agent containers. The detailed design for that belongs to the Flow/Adjutant leads.

## Dependencies and sequencing

| # | Item | Owner | Blocks |
|---|------|-------|--------|
| 1 | This doc reviewed | Scope, with Pylon/Flow review | everything |
| 2 | `--local-auth` issuer + `local-init` seed command | Pylon | Scope init |
| 3 | Validators: expected issuer + explicit JWKS URL + `workfort-local` aud | each service | sign-in |
| 4 | Decision 0047 seed import in each service | each service | bootstrap |
| 5 | Multi-arch (`amd64`/`arm64`) images for all 5 services + Adjutant, pinned by digest | each service / infra | macOS |
| 6 | Docker/Podman `RuntimeDriver` | Flow | agents |
| 7 | Orchestrator + init UI | Scope (after `wi_30ac1e98` lands) | — |
| 8 | Roadmap/naming update on docs.workfort.dev | WorkFort | — |

Items 2, 3, 4, 5 and 6 can run in parallel once this doc is approved.

## Open questions

1. **Image registry** for the public pinned images. Where are they published?
2. **Windows support for the Phase 1 desktop build** (WebView2 vs the Linux WebKitGTK shims). That needs its own
   follow-up ticket.
3. **Resource defaults** (CPU and memory limits per agent container) and how many agents can run at once in
   local mode.
