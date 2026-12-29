# Local Mode: Single-Host WorkFort — Design Spec

**Status:** Draft, revised after Pylon review #scope#4252 Flow review #scope#4254, and WorkFort review #scope#4259 (2026-12-14)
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
│ pylon  sharkfin  hive  flow  combine                             │
│ workfort-adjutant-<wi> (spawned by Flow)                         │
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
- **Stack and runtime updates** (#scope#1356): Scope is the version authority for the Local WorkFort. The
  Tauri command `get_local_stack_updates` compares each service container (image reference, local image ID and a
  settings fingerprint label `dev.workfort.spec`), the worker runtime images Flow starts agents from
  (`adjutant-acp`, `adjutant-native`) and the `workfort-tools` volume (last `adjutant-tools-updater` result)
  with the target manifest, and reports current vs target version/digest per component. Nothing is recreated
  behind the user's back: `apply_local_stack_updates` runs when the user clicks **Update containers** (the
  floating card or Settings › Local WorkFort) and emits `local://update-progress` events for each step:
  `check`, `workers` (running agent workers, labelled `dev.workfort.wi`, need the user's confirmation or a
  wait), `pull`, `tools` (one updater run with `TOOLS_KEEP_VERSIONS=2`), `recreate` (changed services only, in
  start order, named volumes kept), `health`, `agents` (below), `prune` (superseded images of the stack's
  repositories, also former ones, that no container uses; other images on the engine stay).
  - **Persistent agents:** Flow replaces an outdated agent container only when it is stopped, so the update restarts
    every running agent (`dev.workfort.agent`) whose image changed: Flow stops it, Hive wakes it, and Flow makes the new
    container with the same volumes. An agent on hold is not stopped, a sleeping one stays asleep, and only the start
    is repeated. An agent that isn't restarted is a warning; the update still succeeds (`src-tauri/src/local/agents.rs`).
  - **Worker runtime images:** `adjutant.native` and `adjutant.acp` are both `ghcr.io/work-fort/adjutant`, which holds
    both runtimes. It starts `ADJUTANT_RUNTIME`, else `adjutant-acp` if `ADJUTANT_ACP_MODE` is set, else
    `adjutant-native`, and hands over to the other runtime when an agent's Hive profile or a worker's dispatch profile
    names that. So an agent moves between an API key and a subscription account in its own container. Don't pin an
    Adjutant older than `v0.117.2`: before it, that hand-over was missing for dispatched workers, provider checks and
    agents that start with such a profile. The two entries stay separate because Flow has one setting for each
    (`FLOW_LOCAL_NATIVE_WORKER_IMAGE`, `FLOW_LOCAL_WORKER_IMAGE`). Keep all three Adjutant images on the same release.
  - **Update channel (optional):** `local-stack.json`'s `update_channel` may name an HTTPS document
    (`workfort.local-stack-channel/v1`, images by component ID). An entry replaces a pin only when it is the
    same repository, pinned by a `sha256` digest, and a newer release of the same `major.minor` line. The
    channel applied by the last update is kept in `<config>/local/stack-channel.json` and re-checked against
    each app release's pins. `null` (the default) keeps the pinned versions.
  - **Release hygiene:** when cutting a GA release, bump the tags in `src-tauri/local-stack.json` and run
    `mise run stack:pin`: it resolves each tag's multi-arch index digest on GHCR (it must contain
    `linux/amd64` and `linux/arm64`) and writes the `digest` values. `mise run stack:pin -- --check` fails on
    an unpinned or stale image.
- **Lifecycle commands** (Tauri): `local_preflight`, `local_init`, `local_start`, `local_stop`, `local_status`,
  `local_logs(service)`, `local_reset` (destructive and confirmed: deletes the volumes and rotates every key).
- **Default on app quit:** the containers **keep running**, so agents keep working. A setting
  "Stop Local WorkFort when the app quits" changes that.
- **Resource labels:** every container, volume and the network carry the label `dev.workfort.local=1` plus a
  `workfort-` name prefix, so status and reset only ever touch our own resources.

### Network and ports

- Network: user-defined bridge `workfort-local`. Each container's alias is its service name (`pylon`, `sharkfin`,
  `hive`, `flow`, `combine`), and services reach each other at `http://<name>:<port>`.
- Each service listens on `0.0.0.0` inside its container. **Published ports bind to `127.0.0.1` only** (games also
  to `::1`, see [Games](#games)). Scope's
  proxy reaches services through those published ports, because it already connects directly to each service's
  `base_url` (see `pylon-integration-design.md`).
- Proposed host port block: `127.0.0.1:16180–16189`, one port per service. Port 16199 stays reserved for the OIDC
  loopback callback.
- **The port block is fixed before `local-init` and then frozen.** The token issuer contains Pylon's published port
  (see Auth), so preflight chooses the block (default, or the first free alternative), records it, and only then runs
  `local-init`. If the block later has to change (for example another app took the port), that means `local_reset`
  and a re-init. There's no silent remap.

### Games

Pylon serves Arcade games on a listener of its own, at `http://<label>.localhost:<game port>`. Sign-in and the API stay
on `127.0.0.1`, never under `.localhost`, because a game must be on another site than they are.

- **Versions:** only with Pylon `v0.39.0` and Combine `v0.54.0` or later in the manifest (`local/games.rs`). With older
  ones nothing below happens, and the Arcade shows no Play. Combine `v0.70.0` and later need Flow
  `v0.130.0` or later: they write 64-bit numbers as strings, and older Flows can't read their pull requests.
- **Port:** the last free port of the frozen block that no service uses (`16189` by default), saved as `game_port` in
  `<config>/local/config.json`. It never changes afterwards, because game addresses, and with them what the browser
  stores for a game, contain it. If another program has it, a start or update fails and names the port before it stops
  or removes anything, so a running stack keeps running.
- **Published** on `127.0.0.1` and `::1` only (`::1` only if the computer has it): browsers try `::1` first.
- **Pylon's key for Combine:** a new install runs `local-init --app-gateway`. An existing one gets the key with the
  update or start that brings the versions: Pylon and Combine stop, `local-init --app-gateway` runs with an empty seed
  volume for Combine, Combine starts with it, then without it, and the volume is deleted. `app_gateway` in `config.json`
  is set last. Until then every start or update begins again, so an interrupted one is repaired by repeating it; it first
  removes containers that still mount a seed (label `dev.workfort.seed`). If `local-init` can't be started, the old Pylon
  and Combine run again. Once it started, the old Pylon stays off: `local-init` upgrades the database when it opens it.
- **Addresses:** Pylon opens a game only through a `ticket` route (`<label>.localhost`, the game port, the build). The first
  Play of a game makes its route (`/v1/routes`). The label is a hash of the project and app IDs, so a game always has the
  same address: the browser stores data per address. The route also names the released build. Pylon opens any other build
  only for members of the game's team, so playing a newer release moves the route to it. Test builds don't.
- **Browser check:** before the first game opens in a browser, the shell starts a check at Pylon (`/v1/browser-checks`),
  opens its page in the default browser (`local_open_game`) and reads the result. If the browser fails, the player can
  try another installed one, which is checked too and then used for games. The app remembers browsers that passed.
  Games never open in the app's own window or at another kind of address.

### Fort integration

Successful init writes a normal fort entry (`tauri-fort-config-design.md`) with one new field:

```json
{ "name": "local", "local": false, "pylon": "http://127.0.0.1:16180", "managed": true }
```

Note that the existing `local` field means *direct service URLs, without Pylon discovery*, not *on this machine*.
A Local WorkFort fort uses Pylon discovery, so it sets `local: false`. `managed: true` tells the UI to show start/stop/status/logs/reset controls and to have the orchestrator start the
stack (if it's down) before the fort is activated. Discovery uses the existing Pylon path, and Pylon's
`/api/services` returns `base_url`s on `127.0.0.1` published ports.

### UI

Local WorkFort is set up by the **onboarding wizard**, a deck of single-focus screens in the desktop app
(`web/shell/src/components/onboarding-wizard.tsx`; step logic in `web/shell/src/lib/onboarding/controller.ts`). The
approved mock-ups are in `docs/design/onboarding-wizard/` (`node docs/design/onboarding-wizard/preview.mjs`); the
screens built from the real code are in `docs/design/onboarding-wizard/screenshots/app/`.

**When it shows.** At `/`, only in the desktop app, when the user has no fort (the fort list is empty and the
built-in `default` fort has no sign-in). Also, after the container setup started, while the only fort is `local` and its
setup is not finished, so a closed app resumes. Never on Android, in a browser, or when a fort exists. "Sign in to
an Existing Fort" opens today's way of adding a fort (`/forts/default`). A saved state `done` always wins: a finished
setup never comes back, whatever the fort list says. The desktop app's `/api/forts` lists the `local` fort whenever it
has a stored session, next to `default` (`direct_forts` in `src-tauri/src/lib.rs`), so after setup a restart opens the
last place in the local fort; with an unfinished setup it resumes the wizard.

**Nothing runs before the click.** Opening the app reads the saved wizard state and does no port, socket or service
scan. "Run Locally" (or "Secure Start", when there is a choice) starts, in the background and while the person is already on the provider screen:
`local_preflight` (a missing engine, too little disk (under 10 GB), an unsupported CPU or no free port block stop here
with one screen and "Try again"), then `local_init` (or `local_start` when already initialized), then the sign-in of
the local user (Pylon logs them in without a prompt). Boot progress arrives as `local://boot-progress` events. Scanning
for local model servers (`local_scan_llm_servers`) only runs when "Scan for local servers" is clicked.

| Screen | What it does |
|---|---|
| `welcome` | Emblem, "Run Locally", "New or Existing Fort". |
| `local-choice` | Only when the app can also run without containers (`startQuickLocal` in the wizard's dependencies; no build has it yet). **Secure Start** is the container setup. **Quick Start** first asks, in a dialog, whether to use Secure Start instead. Without `startQuickLocal`, "Run Locally" starts the container setup directly. |
| `fort-choice` | **Create a WorkFort Cloud Fort** opens `https://workfort.app` in the browser, a fixed address with nothing added; only the desktop app offers it, because of the mobile stores' rules. **Sign in to an Existing Fort** opens `/forts/default`. |
| `provider` | One row per provider in `lib/onboarding/providers.ts` (OpenAI, Antigravity, Claude, GitHub Copilot, local or compatible model), then quiet "Skip for now". A row opens its next screen at once (#workfort-product#232, approved #workfort-product#246). GitHub Copilot has no API key, so its row opens `connect-copilot` directly, and it shows only when `kinds` of the login keeper in `local-stack.json` lists `github-copilot`. |
| `connect-method` | For OpenAI, Antigravity and Claude: "How do you want to connect?" with **Subscription** (sign in with the ChatGPT, Google or Claude account) and **API key**. Subscription is offered only while its keeper is on and has its key: the auth keeper for ChatGPT, the login keeper for the other two. Without it the row opens `connect-key` directly. Local skips the question. |
| `connect-chatgpt` | The ChatGPT subscription. Nothing is downloaded: "Continue with ChatGPT" creates the Hive account (`openai-chatgpt`), and the app signs in through the browser ([provider sign-in](frontend/provider-sign-in.md)). |
| `connect-key` | One key field, Enter or Next. When the provider answers `model_not_found`, the form comes back with the reason and one extra field, **Model**, filled with the model that was tried; Next tests again with what it holds. Never shown otherwise. |
| `connect-local`, `connect-local-found` | "Scan for local servers" (click only) lists what answered; a click connects at once. Address, optional key and model are the manual way. |
| `starting` | Progress, expandable Details, quiet Proxy settings. Shown while the stack comes up and while the provider is saved and tested. |
| `ready` | "Open WorkFort", quiet "Add another provider". |
| `fix-engine` | What to do (install or start Docker or Podman, free disk space…) and "Try again". |
| `fix-network` | Opens by itself when a download, or the test of OpenAI or Anthropic, cannot connect: proxy address, user, password, certificate file, "Try again". After a provider test the key stays in memory and "Try again" tests the provider again. An unreachable local server returns to its own form instead. |
| `proxy` | The same fields, opened from the quiet "Proxy settings" button; Save and Back both return to the screen it was opened from (also on `starting`, also after a resume). It stays open while setup or the provider test finishes behind it; on leaving, the person goes to where they should be by then (`ready`, or the failure screen when setup failed meanwhile). |

**Providers.** The provider is saved in Flow (`POST /forts/local/api/flow/v1/agent-providers`, kinds `anthropic` and
`openai_compatible`, which needs a base URL), then tested (`POST …/{id}/test`, up to 120 s); the first provider becomes
the default. A key typed before the stack is up stays in memory only (never in the saved wizard state, logs, URLs or
browser storage), the wizard waits on `starting`, then saves and tests it once Flow is healthy. Default models: `gpt-6.2-sol` for OpenAI, `claude-sonnet-5-5` for Anthropic (constants in `providers.ts`). A failed test returns
to the form with the reason and what was typed (an unreachable OpenAI or Anthropic opens `fix-network`, see above); a second try updates the provider that was created. Page and key never
meet again after the save: the field is emptied.

**Proxy settings** are saved with `local_apply_network_config`, which pushes them to Flow and Combine; afterwards the
wizard retries what failed. The page never receives a saved password: the password field stays empty and, when it is
left empty while a password is saved, the page asks Rust to keep the stored user name and password
(`keep_credentials`). The certificate is chosen with a file picker and sent as PEM text.

**Neutral colours.** Inside the wizard the main buttons and the progress bar use the mock-ups' black and white in both
schemes, not the app's accent (the tokens are overridden on `.wizard` only). A scan that ends after the person left
`connect-local` is dropped.

**Resume and finish.** `local_wizard_state_set` holds only `{version, started, providerSaved, skipped, done, step}`.
After a restart the wizard continues at the provider list (setup had started, no provider saved) or at `ready`
(through `starting` until the stack is up). "Open WorkFort" calls `completeLocalOnboarding` (starts the first agent and
opens #general); if that fails the screen shows the error with "Try again" and "Open #general anyway". "Skip for now"
finishes setup without starting the agent and opens `/forts/local`. Either way the state becomes `done` and the wizard
never shows again. Settings pages for providers and network are separate work.

**Mobile (Android/iOS): no mode selection.** Phones have no container runtime, so the Local WorkFort option is
never shown there and the setup screen keeps only the existing remote options (Direct / Pylon). The orchestrator
module is compiled only for desktop (`#[cfg(desktop)]`), and its Tauri commands aren't registered on mobile. A
phone can't reach a desktop's Local WorkFort either, because ports bind to `127.0.0.1` only. Making that possible
is a possible future option (an explicit LAN or Tailnet exposure toggle) and is out of scope for v1.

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

Pylon itself validates its own tokens in-process when `--local-auth` is set, so it needs no JWKS round-trip.
Pylon already separates `probe_url` (container network) from the advertised `base_url` (`127.0.0.1` published
port), so discovery needs no Pylon change.

Bind scope (answering #workfort#4240): the issuer listens on the container network, and its port is published to
the host only on `127.0.0.1`. No TLS.

**Signing key:** stored on Pylon's named volume `workfort-pylon-data`. It is generated at init and rotated **only**
by `local_reset` (re-initialize).

**Accepted risk (v1):** auto-login without a password means any process or OS user on the host that can reach
`127.0.0.1:<pylon port>` can obtain a token. Pylon narrows this by accepting authorize requests only with
`client_id=workfort-app`, the exact `redirect_uri` `http://127.0.0.1:16199/auth/callback`, and PKCE `S256`. It's
still host-trust only, which is acceptable for a single-user local install. A later option is an app-held secret
(e.g. Pylon requires a one-time bootstrap token that Scope keeps in the OS keychain).

### Agents and CLIs: static keys

Use the existing scoped keys (`sfk_` / `hvk_` / `flk_` / `cbk_`) over plain HTTP on `workfort-local`.

### Bootstrap contract (answering #workfort#4240)

1. Preflight fixes the port block (see Network and ports). The orchestrator then creates the volumes and network
   and runs a **one-shot** `pylon local-init --seed-out /seed/` container with **one temporary volume per consumer**
   mounted at `/seed/<consumer>/` (`workfort-seed-sharkfin`, `-hive`, `-flow`, `-combine`, `-scope`, plus `-auth-keeper` and `-login-keeper`). It writes
   `/seed/<consumer>/seed.json`. Separate volumes avoid needing volume-subpath support (Docker Engine 26+ /
   Podman `subpath=`), so older engines work. Pylon generates:
   - its signing key (written into its own data volume, not the seed),
   - the local user record (from OS user name and display name, passed as flags by Scope),
   - per-service admin keys, plus the keys Flow needs to mint agent identities.
2. **Key ownership:** Pylon only generates the random plaintext **in each service's documented key format**
   (`sfk_` / `hvk_` / `flk_` / `cbk_`). Hashing, storage and scopes stay with the owning service: its 0047 import
   hashes and stores the caller-supplied key. Each service lead must confirm their import accepts a caller-supplied
   key.
3. On first start, each service mounts **only its own seed volume** read-only at `/seed` and
   imports it through its **Decision 0047 DB-backed config/permissions import path**, so there's no second,
   file-based config path. A service without 0047 blocks local mode.
4. The orchestrator reads `scope.json` once and stores what Scope needs (the local fort session config) in app
   data with `0600` permissions. Once every service reports healthy, it **deletes all `workfort-seed-*` volumes**.
   Keys never show up in UI text or logs.
5. `--peer-url flow=http://flow:<port>` gives Hive a key that may only start and stop agents on Flow. Hive keeps it in
   its own data volume. The Flow, Hive and Pylon versions in `local-stack.json` must all support it. A fort
   initialized before this flag has no such key, so its Hive cannot wake agents until `local_reset`.

6. **Sign-in keepers' keys (Pylon `v0.21.0`).** `local-init` runs with `--auth-keeper --owner auth-keeper=0:0` and
   `--login-keeper --owner login-keeper=0:0`. Each creates its own Hive key (`hvk_`), which `local-init` writes only to
   Hive's seed and to `/seed/<keeper>/seed.json` (`peers.hive.key`). Pylon creates these keys at first setup only, so an
   install set up without them can't get them later without `local_reset`. The keepers have no service container: the
   volumes `workfort-seed-auth-keeper` and `workfort-seed-login-keeper` are created, mounted into `local-init` and
   removed with the other seed volumes. Before it removes the `local-init` container, the app reads both seeds as
   root through the engine (like `scope`) and stores `peers.hive.key` of each in the `SecretStore`
   (`hive.keeper_key.auth-keeper`, `hive.keeper_key.login-keeper`). Parsing is strict: a missing or empty key fails the
   setup with a message that names the keeper, never a key, and nothing is stored until both seeds parse. The keys never
   appear in logs, events, errors or `Debug` output. `local_reset` deletes both. An install set up before this simply
   has no keys; `secrets::keeper_key` tells whether a keeper's key is stored (`keeper_keys_present`: both). The
   auth keeper's container, Hive's `HIVE_DEFAULT_KEEPER` and Flow's `FLOW_LOCAL_AUTH_KEEPER_DIR` are described in
   [Sign-in keepers](#sign-in-keepers) below; the login keeper, `HIVE_DEFAULT_LOGIN_KEEPER` and
   `FLOW_LOCAL_LOGIN_KEEPER_DIR` are described there too.

### Sign-in keepers

A keeper is an Adjutant container that signs accounts in and keeps them signed in. The auth keeper
(`adjutant-native`) serves ChatGPT subscriptions and API keys that Hive lists for it; the login keeper
(`adjutant-acp`) serves Claude and Antigravity accounts ([below](#the-login-keeper)). Both run the image
`ghcr.io/work-fort/adjutant`, and `ADJUTANT_RUNTIME` names the runtime. The code is in
`src-tauri/src/local/keeper.rs`; what differs between keepers (image, tools mount, settings names) is in `KeeperDef`.

**Built, but switched off.** `local-stack.json` has one switch per keeper: `keepers.auth-keeper.enabled` and
`keepers.login-keeper.enabled`, both default `false`; each works with the other one off. Everything below applies only to a keeper whose switch is on AND whose key this install has
(`secrets::keeper_key`). While it is off there is no keeper container, no `HIVE_DEFAULT_KEEPER` on Hive, no
`FLOW_LOCAL_AUTH_KEEPER_DIR` on Flow, and no new folder or volume. A later, small change turns the switch on, after Flow's
check on a real Docker and rootless Podman (wi_78ae20dd).

- **Container** `workfort-auth-keeper`: image `adjutant` (the manifest's `adjutant.native`), the `workfort-local` network (alias
  `auth-keeper`), no published ports, `unless-stopped`, the `dev.workfort.local` and `dev.workfort.service=auth-keeper`
  labels, `NET_RAW` and `NET_ADMIN` dropped, `no-new-privileges`. Settings (names from Adjutant `v0.77.0`,
  `native/README.md`): `ADJUTANT_RUNTIME=adjutant-native` (which of the image's runtimes starts), `ADJUTANT_AUTH_KEEPER=true`, `ADJUTANT_AUTH_KEEPER_SHARE_DIR=/run/workfort-auth`,
  `HIVE_URL=http://hive:<port>` (as in the seed's `peers.hive.base_url`), `HIVE_TOKEN_FILE=/state/hive-token`,
  `ADJUTANT_STATE_DIR=/state`. Proxy and extra certificates as for the other Adjutant containers
  (`ADJUTANT_PROXY_FILE`, `ADJUTANT_EXTRA_CA_FILE`, from `network.rs`), but from a volume of the keeper's own
  (`workfort-auth-keeper-network`): the shared `workfort-network` volume is replaced on every tools download, which
  can't happen while a container mounts it. The keeper reads its network settings when its container is made; a change
  of the settings takes effect on its next recreation (update), as with Flow's workers started before it.
- **The key** goes from the `SecretStore` into the private state volume `workfort-auth-keeper-state` through the
  engine (`upload_files` into the created container, mode `0600`, owner `1000:1000`) before the first start, and again
  whenever the container is recreated. It is never in the environment, a label, the command, a log, an event, an error
  (errors are scrubbed) or the share folder. The state volume is mounted by this keeper only, is created with the
  `dev.workfort.local` label, and survives restarts and updates; `local_reset` removes it.
- **Folders.** The share folder is `<local-state>/auth-keeper` on the host (`<local-state>` is `<config>/local`), mode
  `0700`, mounted writable at `/run/workfort-auth` (with `:z`, as Flow asks, for SELinux hosts). `<local-state>/login-keeper` is
  left free next to it; neither is inside the other. A link or a file in its place is refused.
  `local_reset` removes the folder without following links (a link is removed, never its target).
- **Hive and Flow.** `HIVE_DEFAULT_KEEPER=auth-keeper` on Hive, and `FLOW_LOCAL_AUTH_KEEPER_DIR=<the folder as the host
  sees it>` on Flow (Flow hands it to the engine). They are part of the services' settings fingerprint, so switching
  the keeper on or off recreates just those two.
- **Life cycle.** The keeper starts after Hive is healthy (`init`, `start` and the update, which also recreate it for a
  new Adjutant version, with its volumes), stops before the services with the other containers, and is removed in
  `local_reset` (container, volumes, folder). A keeper that doesn't start, or has no key, is reported (progress event
  `keeper` with status `error`) and never stops the rest of Local WorkFort. `local_status` has a `keepers` list
  (`enabled`, `has_key`, container `state`). The update check lists a running keeper as the component `auth-keeper`
  and doesn't count it as an agent worker.
- **The key is there before every start.** The key is stored again before every start of a stopped keeper (the app may
  have stopped between creating the container and storing the key), and a container that was just created is removed
  again when its key can't be stored, so no keeper container can run without its key.
- **Changed proxy or certificate settings.** The container's fingerprint holds only the settings' file names, and nothing
  derived from the password goes into a label. So when the user saves the settings (`local_apply_network_config`) a
  keeper that has a container is created again with its state volume kept: a running one is started again with the new
  settings, a stopped one is only removed and made at the next start. Nothing happens while every keeper is off.
- **Folder ownership.** The keeper runs as `1000:1000`, which is a different user on the computer on rootless Podman
  (and on Docker when the computer's user isn't 1000). So before a keeper is started or created (never for one that is already running and unchanged), after the folder is
  made (`0700`, never widened), a one-off container (`workfort-keeper-prepare`, the tools updater's image, `0:0`, hardened
  like the other helpers) mounts only this folder at `/target` and runs `chown 1000:1000 /target` (`tools::chown_bind`,
  as `chown_volume` does for the tools volume). The ID on the computer needn't be worked out. It also runs for an
  existing folder and after every restart of a stopped keeper; `prepare_share_dir` ignores a refused `chmod` because the folder belongs to
  the keeper's user by then. A failure stops that keeper only, with a readable error (`<keeper>'s folder: ...`). macOS and
  Windows (Docker Desktop) skip this step: the file sharing maps the owner itself.
  `local_reset` first empties each real folder from a one-off container as `0:0` (`find /target -mindepth 1 -delete`,
  which never follows links), as the computer's user can't delete what the keeper wrote, then removes it as before
  (links are removed, never followed): the empty folder still belongs to the keeper's user, so `remove_dir` is tried first
  (the computer's user may delete it but not open it) and `remove_dir_all` only if that fails. Keys and sign-ins appear in none of this.

#### The login keeper

Container `workfort-login-keeper` (alias `login-keeper`), everything else as for the first keeper (network, labels,
dropped capabilities, restart policy, the proxy settings from its own `workfort-login-keeper-network` volume).

- **Image** `adjutant` (the manifest's `adjutant.acp`; an update of that image updates this keeper, and the update check lists it
  as `login-keeper`).
- **Settings:** `ADJUTANT_RUNTIME=adjutant-acp`, `ADJUTANT_AUTH_KEEPER=true`, `ADJUTANT_AUTH_KEEPER_SHARE_DIR=/run/workfort-auth` (this switches Adjutant's
  login mode on), `ADJUTANT_STATE_DIR=/state`, `HIVE_URL`, `HIVE_TOKEN_FILE=/state/hive-token` (mode `0600`, owner
  `1000:1000`, stored as for the first keeper).
- **Tools.** The image has neither `claude` nor `agy`. The workers' tools volume (`workfort-tools`) is mounted
  **read-only** at the manifest's tools path (`/opt/workfort/tools`). The app makes that volume (with its own label) if
  the tools aren't downloaded yet, so the keeper starts; the tools updater writes into the same volume later, so the
  keeper sees them without a restart. Adjutant resolves `claude` only once, at its start, so the keeper gets
  `CLAUDE_CODE_EXECUTABLE=<tools path>/bin/claude` (from the manifest's tools path; the first keeper doesn't get it).
  With that setting, `claude`, `agy` and `claude-agent-acp` are all found without a restart (Adjutant `v0.77.0`). Since Adjutant `v0.77.1` the login keeper looks for `claude` and `agy` again at each sign-in and each renewal.
- **Folder** `<local-state>/login-keeper`, mode `0700`, a sibling of the first keeper's folder, never inside it.
- **State volume** `workfort-login-keeper-state`, its own, mounted by no other container, kept across restarts and
  updates. It holds the complete sign-ins: if it is lost, people must sign in to Claude again. Only `local_reset`
  removes it.
- **Hive and Flow** hear of it only when it is on and this install has its key: `HIVE_DEFAULT_LOGIN_KEEPER=login-keeper`
  and `FLOW_LOCAL_LOGIN_KEEPER_DIR=<the folder as the host sees it>`.
- **Account kinds:** `kinds` in `local-stack.json` lists what the pinned image signs in (`claude-acp`, `agy-acp`,
  `github-copilot`), and `local_status` passes it on. The wizard shows the GitHub Copilot row only because the kind is
  listed. The pin is Adjutant `v0.117.2`: its login keeper signs `github-copilot` accounts in since `v0.85.0` (a link and a
  one-time code in Hive's sign-in request, with `needs_input` false; the token goes to
  `<folder>/<credential_ref>/github-token`) and reports the account's models to Hive since `v0.87.0`. The wizard needs that
  list, as Copilot has no default model. Don't pin an older Adjutant while the kind is listed.

#### Switching keepers on for testing

For the final check in the released app (wi_f03fb78b) the environment variable `WORKFORT_LOCAL_KEEPERS` switches keepers
on without a new release. **It is a tool for testing, not for users.** It is read once, when the app starts: a
comma-separated list of keepers, such as `auth-keeper,login-keeper`.

- Unknown names are ignored, with a warning in the log. Without the variable nothing changes.
- It only switches keepers on, never off, and an install without keys still gets none (the key check is the same).
- The log says which keepers it switched on (`WORKFORT_LOCAL_KEEPERS: switched on ...`).
- Start the installed app with it set in its environment, for example `WORKFORT_LOCAL_KEEPERS=login-keeper workfort`
  from a terminal (Linux, `/usr/bin/workfort`), or `open -a WorkFort --env WORKFORT_LOCAL_KEEPERS=login-keeper`
  on macOS, or `$env:WORKFORT_LOCAL_KEEPERS="login-keeper"; & "<install folder>\WorkFort.exe"` in PowerShell on Windows. An
  app that is already running must be quit first, and a tray or autostart launch doesn't have the variable.

### Onboarding agent (#workfort-product#208)

When local onboarding completes, the shell calls `completeLocalOnboarding` (`web/shell/src/lib/local-onboarding.ts`).
It runs the Tauri command `local_bootstrap_onboarding_agent` and then opens `#general` of the local fort. The command
calls Hive as the signed-in user: create the agent, assign Hive's built-in `onboarding` role, set its profile if one was
chosen, `PUT /v1/agents/{id}/wake-spec` (size only) and `POST /v1/agents/{id}/wake`. Flow then creates the container.
The app holds no prompt or role text and creates no agent container. Repeating the command is safe.

The agent's ID is `local-worker-onboarding`, because the seed policies grant agent rights to `local-worker-*` only.

## Agents: Flow local worker runtime (owned by @flow, `wi_be027755`)

Flow has two runtime ports (`internal/domain/ports.go`). **`WorkerLauncher`** (`SpawnWorker` / `TeardownWorker`)
spawns the ephemeral per-work-item Adjutant workers; today that's the `nexus` implementation. **`RuntimeDriver`** is
the agent-pool/volume port. Local mode v1 needs only a **Docker/Podman `WorkerLauncher`**. Pooled agents
(`RuntimeDriver`) wait until local mode actually needs them.

### Contract

1. **Engine access:** mount the engine's **Unix socket from inside the runtime's Linux VM** into Flow's container.
   Docker Desktop, OrbStack and Colima expose `/var/run/docker.sock` to containers. Podman machine (macOS/Windows)
   exposes its rootful socket at `/run/podman/podman.sock`, and native Linux uses the host socket. The orchestrator
   works out the right in-VM path during preflight and bind-mounts it at the **fixed container path**
   `/run/workfort/engine.sock` (Flow's `FLOW_LOCAL_ENGINE_SOCKET` defaults to that). It is always the VM-side Unix
   socket, never a Windows named pipe, with no TCP and no host proxy. **Rootless Podman** (native Linux): mount
   `/run/user/<uid>/podman/podman.sock`, run Flow with the matching user namespace (`--userns=keep-id`), and on
   SELinux hosts disable labelling for that container (`--security-opt label=disable`), because `:z` relabelling
   of a socket is unreliable. Preflight checks that Flow can call `/_ping` through the mount before init finishes.
   Flow's v1 call: a Scope-hosted API was rejected because containers outlive the app, so spawns and teardown
   reconciliation must keep working while Scope is closed. Socket access is root-equivalent *inside the user's own container VM*, which is acceptable for
   single-user local mode.
2. **Network and env:** workers join `workfort-local`. The Adjutant image ref comes from the stack manifest
   (`images.adjutant`, pinned by digest) and is passed to Flow as config. Workers get plain-HTTP service URLs
   (`SHARKFIN_URL=http://sharkfin:<port>`, likewise for Hive, Flow and Combine) and **no** Nexus or mTLS settings.
3. **Secrets:** `local-init` gives Flow **per-service key-minting admin keys** (Sharkfin, Hive, Combine), not a
   pre-minted agent key set. At spawn, Flow mints per-worker keys for that worker's identity; at teardown, it revokes
   them. Flow copies them into the **created, not-yet-started** container (`PUT /containers/{id}/archive`) at
   `/run/workfort/keys/<service>`, mode `0400`, with the tar entries' UID/GID set to the Adjutant image's runtime user
   (read from the image config's `User`). That lands in the container's writable layer, not a tmpfs, which is
   accepted for v1: they're never in env or `docker inspect`, there's no startup race, and they're deleted when the
   container is removed. RAM-only tmpfs would need a start-handshake, so it's deferred. Model credentials
   (e.g. Claude) are entered in Scope, kept in the OS keychain, seeded to Flow, and delivered the same way.
4. **Workspaces:** each work item gets a named volume `workfort-ws-<wi>` mounted at `/workspace`, and Adjutant
   clones from local Combine over `workfort-local` with its `cbk_` key. There are no btrfs clones and no
   host-folder bind mounts in v1 (they cause UID and filesystem trouble on macOS and Windows).
5. **Lifecycle and labels:** containers are named `workfort-adjutant-<wi>` and labelled `dev.workfort.local=1`
   plus `dev.workfort.wi=<wi>`, so `local_status`, `local_stop` and `local_reset` cover workers and their volumes too.
   `TeardownWorker` removes the container and its workspace volume.
6. **Agent tool binaries:** the public `ghcr.io/work-fort/adjutant-*` images deliberately leave out proprietary
   agent CLIs. On the cluster these come from a read-only NFS mount filled by `adjutant-tools-updater`. In local
   mode, the orchestrator creates a **`workfort-tools` named volume**, runs `adjutant-tools-updater` as a one-shot
   at init and on each app update (and on demand from the UI), and Flow mounts it **read-only** into every worker at
   the same path the cluster uses. Users with no proprietary CLI can use `adjutant-native` with an API key instead.
7. **Sizing:** uses Flow's existing `domain.WorkerSizing`. The default is **2 cores / 4 GiB per worker** with
   **at most 2 concurrent workers**. Preflight reads the engine VM's resources: below 8 GiB it sets concurrency to 1,
   and below 6 GiB it warns the user to enlarge the Docker/Podman VM.

## Agent providers and credentials

This is the user-facing configuration surface in the WorkFort application: **Settings → Agent providers**. It
follows Adjutant's dual-mode design (#workfort#4264; Adjutant tracks it in `ins_780065de`), so the exact
fields will follow that design.

| Provider type | Adjutant mode | User enters | Notes |
|---|---|---|---|
| ACP agent CLI (e.g. Claude Code) | ACP | Sign-in through the CLI's own login flow | The CLI binary comes from the `workfort-tools` volume (Agents §6) |
| Anthropic API | native | API key, optional **base URL** | — |
| OpenAI-compatible | native | **base URL** + API key | Covers proxies such as Langfuse |
| GitHub Copilot | native | GitHub sign-in (device flow) | Token refresh is handled by Adjutant |

- **Storage:** the OS keychain in the app is the source of truth. On save, the app pushes the credential into
  Flow's secret store through Flow's API, over the local static-key channel. Flow delivers it to workers the same
  way as other keys (Agents §3: files only, never env). Removing a provider deletes it from both places.
- **Selection:** one provider is marked as the default. Each project (and each work item, as an override) can name
  a different provider, and Flow passes that choice to the worker it spawns.
- **Base URLs that point at the host:** inside a container, `localhost` / `127.0.0.1` is the container itself. If a
  base URL names the host's loopback, the app rewrites it to `host.docker.internal` (Docker Desktop, OrbStack) or
  `host.containers.internal` (Podman) and shows that it did. Preflight checks that the engine supports the alias.
- **ACP sign-in flows** run in a short-lived helper container that has the tools volume mounted. The resulting
  credential files are captured into Flow's secret store, so users never sign in again per worker.
- **Model:** each provider has a default **model** field. Projects and work items can override the provider, the
  model, or both, and Flow passes the resolved pair to the worker (Adjutant pins it, `wi_10e5fccb`).
- **TLS for custom base URLs:** each provider can optionally take a **custom CA bundle** and an **mTLS client
  cert/key** for its base URL. These are stored like keys (keychain → Flow secret store → files) and exposed to
  Adjutant as `*_FILE` settings.
- **Credential refresh has a single owner.** Workers mount provider credentials **read-only** and never write them
  back. Flow owns refresh for captured ACP and Copilot credentials. Before expiry, Flow runs a short-lived Adjutant
  refresh container (it holds the provider's refresh token), writes the result to its secret store, and new workers
  get the fresh copy. Running workers pick it up on their next spawn. The refresh container runs Adjutant's existing
  `--auth-keeper` logic, so there's no second implementation. Flow runs **at most one refresh per credential at a
  time**, because refresh tokens rotate on each use (#workfort#4360). Details are in `wi_10e5fccb`.
- **Validation:** "Test" runs a minimal request through a one-shot worker container on `workfort-local`, so it
  checks the same network path the agents use. It shows the **resolved provider, model and base URL** along with
  the result.

## Dependencies and sequencing

| # | Item | Owner | Blocks |
|---|------|-------|--------|
| 1 | This doc reviewed | Scope, with Pylon/Flow review | everything |
| 2 | `--local-auth` issuer + `local-init` seed command (after Pylon `--db` / 0047 lands) | Pylon | Scope init |
| 3 | Validators: expected issuer + explicit JWKS URL + `workfort-local` aud (Flow: aud already supported via `--oidc-audiences`; adding `--oidc-jwks-url`) | each service | sign-in |
| 4 | Decision 0047 seed import in each service, **accepting caller-supplied keys**. Status: Sharkfin live; Flow `wi_6870722f` PR open; Combine `wi_63314066` and Pylon `wi_a9e6318d` in local review; Hive `wi_4c277444` in progress | each service | bootstrap |
| 5 | Multi-arch (`amd64`/`arm64`) images on `ghcr.io/work-fort/` (already published per `docs/service-contract.md`). The stack manifest pins them by digest | Scope | — |
| 6 | Docker/Podman `WorkerLauncher` (`wi_be027755`) | Flow | agents |
| 7 | Orchestrator + init UI | Scope (after `wi_30ac1e98` lands) | — |
| 8 | ~~Roadmap/naming update on docs.workfort.dev~~ done (`617b57f`) | WorkFort | — |
| 9 | Adjutant dual-mode (ACP + native Anthropic / OpenAI-compatible / Copilot), `wi_10e5fccb` in `ins_780065de` | Adjutant | provider settings |
| 10 | One uniform key API on **Hive's existing `/v1/api-keys` shape**, used by Flow's `HTTPKeyMinter` (#scope#4301): `POST /v1/api-keys` `{name, principal, scopes?, expires_at?}` → `{id, key, …}` (creates the agent identity if missing); `GET /v1/api-keys?principal=`; `DELETE /v1/api-keys/{id}` (`404` counts as success). Each worker gets its own identity, `local-worker-<wi-with-hyphens>`, and teardown lists that identity's keys and revokes them all. Hive: exists. Sharkfin: `wi_03753408`. Combine: `wi_54da3588`. The seed grants Flow `agent:manage` (Hive), `policy:admin` (Combine) and identity admin (Sharkfin); each seed also defines a **`local-worker` role** (standard agent permissions), which 0047 policy grants to every principal matching `local-worker-*`, so a newly minted key can do its job (#scope#4304); **worker keys always carry explicit, minimal `scopes`**, taken from Flow's seed per service. Flow refuses to mint with an empty list, because in some services an unscoped key with no policy loaded is all-powerful (#scope#4308). Local mode always starts services with their seeded 0047 policy loaded, and **every service refuses to start in local mode without one**. Each 0047 matcher needs prefix-glob principals (`local-worker-*`, trailing `*` only); Hive is adding them in `wi_31249bf0` Combine's base URL is `<combine>/api` | Sharkfin, Combine, Pylon (seed) | agents |

Items 2, 3, 4, 5, 6, 9 and 10 can run in parallel once this doc is approved.

## Open questions

1. ~~Image registry~~ resolved: public multi-arch images on `ghcr.io/work-fort/` (#scope#4259).
2. **Windows support for the Phase 1 desktop build** (WebView2 vs the Linux WebKitGTK shims). That needs its own
   follow-up ticket.
3. ~~Resource defaults~~ resolved: see Agents → Sizing.
