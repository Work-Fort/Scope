# Permission editor and Access page

One editor shows who can do what in every service that serves `workfort.policy.v1` (Proto `docs/policy-v1.md`). The design is in [`docs/design/permission-editor`](../design/permission-editor/README.md). The editor itself is `@workfort/ui`, whose source is in Pylon (`web/shared-ui`); `web/shell/src/access` has the pages around it.

| Where | What |
|---|---|
| Settings > Access | Every service that advertises the contract, and Hive's bundles |
| `/forts/{fort}/access/service/{name}` | The editor for one service |
| `/forts/{fort}/access/bundles?name={bundle}` | Hive's bundles: who has them, and what they allow in every service |
| `shell/permission-editor` | The same editor, for an app to embed |

## Which build of the editor a fort gets

There is one source with two builds. `web/shell/src/lib/shared-ui.ts` chooses, in the same way for the pages and for apps that embed the editor:

| Fort | Editor |
|---|---|
| **Embedded:** its stack runs inside Scope (`embedded` in `/api/forts`, from `embedded: true` in the server's `config.yaml`) | The npm package `@workfort/ui`, compiled into Scope. Nothing is asked of `/api/shared-ui`. |
| **Connected:** every other fort, also one in containers on the same computer | The build that the fort's Pylon delivers |
| Connected, and its Pylon itself answers `404` to `GET /api/shared-ui/manifest` (an older Pylon), or `/api/forts` lists it without a Pylon | None: the page says "This Fort does not provide Access settings." |
| Not in `/api/forts`, or Scope can't look it up | None: the page shows an error |

Every problem is an error with a **Try again** button. A connected fort never gets the compiled copy, and the rest of Scope goes on working.

Before Scope fetches any code of a delivered build, the manifest has to follow the rules in Proto's `workfort/pylon/v1/shared_ui.proto`, except that the Voidable versions only lead to a warning:

- **Voidable:** `compatibleSince <= built_with <= version`, for `@voidable/ui` and `@voidable/theme` each. Otherwise, and for a version that is missing, malformed or `0.0.0`, the build is loaded with a "UI version mismatch" warning above it, so that nobody is kept from administering a fort.
- **Interface:** one that both sides support (`SHELL_INTERFACE_VERSIONS`), and that the module accepts.
- **Hash:** Scope compares the entry's bytes with `entry_integrity`, then loads it as a script with that `integrity`, so the browser checks what it runs.

The build gets Scope's own Voidable through Module Federation and brings its own Solid. A page keeps the build that it loaded first, whatever Pylon is upgraded or rolled back to; another fort is another page. While there are unsaved changes or a save is running, the editor is marked `data-wf-busy`, so no update reloads the page. A draft that is kept after leaving the editor counts too (`keepsWork` in `src/lib/updates.ts`).

`scope-server` and the apps pass on `/forts/{fort}/api/shared-ui/manifest` and `/forts/{fort}/api/shared-ui/builds/{build_id}/{path}` with the user's sign-in for that fort, and nothing else below `shared-ui`. They refuse redirects. A `404` for the manifest that comes from Pylon gets the header `X-Scope-Shared-UI: not-delivered`; Scope's own `404`s never have it, and the shell takes them as errors.

## What a service has to do

1. List `workfort.policy.v1` in `capabilities` of its `/ui/health` manifest, and its base path in `capability_base_paths`. Scope never guesses the path: without it, the service is listed but can't be opened.
2. Serve `GET <base>`, `GET <base>/capabilities` (with `bundles_supported`) and `GET <base>/revisions`, `GET <base>/revisions/{revision}`. While a service answers `404`, `405` or `501` to `GET <base>/revisions`, the History tab says that it doesn't keep a history yet; other errors are shown as errors.
3. To let people change access, also serve `PUT <base>`, `POST <base>/validate` and `POST <base>/rollback`, and answer `can_replace`.

Bundles come from Hive's `/v1/policy/shared/bundles` and people from its `/v1/directory/teams`. When either fails, the editor says what is missing and shows the rest.

## When access can be changed

Both of these have to hold for a service. Otherwise its editor is read-only and says why.

- The service answers `can_replace: true`.
- `POST <base>/validate` exists. A service that only serves reading can still answer `can_replace: true`, as Combine does until its wi_8d24b9f3. Editing turns on by itself once the service serves it.

## Advanced (HuJSON): the policy as text

The tab is there whenever `GET <base>` answers `snapshot.hujson`. It edits that text, with its comments and the service's own settings, and sends it as `draft.hujson` to `validate` and `PUT`, with `base_revision` and the note. The text is never made from `snapshot.policy`, which can leave things out.

- **Services that take only text.** Nexus refuses `draft.policy` with `structured_draft_unsupported`, because its rules have `limits` and a `vm_scope`. The editor sees this in the `validate` request that it sends when it opens, in an error (`422`) as well as in the `issues` of a `200`. The Access tab is then a read-only summary that says why; Advanced and rolling back still work. History and the rollback dialog also show the changed lines of the text. For other services they do so when no access changed.
- **One kind of change at a time.** While the Access tab has unsaved changes the text is read-only, and the other way around, so that saving one never undoes the other.
- **Someone else saved (`409`).** The edited text is kept. After loading the new version, the user discards it, or keeps it and reviews it against that version. It can't be saved before that.
- **Before the first save** (revision `0`, no `hujson`), a service that takes only text starts with an empty one. A saved version without `hujson` is never offered as empty: the editor is read-only.
- `line` and `column` of an issue are shown, with a button that goes to the line. Every test in the report is listed, passed or failed.

## What validating says

The editor always validates a draft before it can be saved, and shows what the service answers:

- **Refused for this caller** (`policy_admin_required`, `super_admin_required` or `forbidden_change`, or `403` when saving or rolling back): says that they don't have permission, with the service's reason. Flow lets a delegated admin (`policy:operate`) save only groups and rules that don't change who holds a privileged permission.
- **Errors and failed tests:** why it can't be saved.
- **Warnings:** shown before saving. For example, Flow saves a rule with several scopes as several rules (`rule_split`).

Paths such as `rules[2]` at the start of a message are replaced by who the rule is for.

Not every service takes Hive's bundles; Flow doesn't yet. `bundles_supported` in the answer to `GET <base>/capabilities` (Proto v0.88.0) says so, also to someone who may only read:

| `bundles_supported` | Editor |
|---|---|
| `true` | Offers bundles, and counts what Hive gives through them |
| `false` | Neither |
| Missing (an older service) | Tries it out, as below |

For an older service, the `validate` request that the editor sends when it opens also assigns every bundle to a made-up name. A service that refuses all of them with `unknown_bundle` is treated as `false`, any other as `true`. When the caller may only read (nothing is tried then) or the service can't validate, Hive's bundles are counted.

For Hive's bundles, the page reads the bundle that is shown from `/v1/policy/bundles/{name}`, which answers `can_replace` for the caller (Hive v0.99.0). Without `can_replace: true` the bundle is read-only and the page says why. Hive leaves a false value out, so a missing one means false, from an older Hive too. The page can't create bundles.

Hive takes one change at a time, and a bundle only as a whole. So saving first reads what Hive has now and puts only the user's own changes on top. When an update fails, the ones before it stay saved, and only those that hadn't run stay unsaved. Each update names the revision it is based on (`If-Match`), so Hive refuses it when someone else saved in between.

## How answers are worked out

The editor (`src/access/model.ts` in `@workfort/ui`) works out who has what from the policy, the bundles and the teams, so that it covers unsaved changes and can say which layer gave each capability. It doesn't call `eval`, and doesn't know about administrators built into a service. The service always has the last word.

- A scope whose every value is `*` counts as none. It is shown as "Everywhere (unscoped)", also before saving.
- An `explicit_only` capability comes only from a rule that names it, never from a wildcard or a bundle. The bundle page doesn't offer these; one that a bundle names anyway is shown as giving nothing.
- A team that Hive doesn't list gives access to nobody in the counts, and is named instead.

## Embedding it in an app

The shell exposes `./permission-editor` from its own `/remoteEntry.js`. It needs Scope's page around it (Voidable, the theme and the styles come from the shell), so it works in a mounted service UI, not on its own.

```ts
import { loadRemote, registerRemotes } from '@module-federation/runtime';

registerRemotes([{ name: 'shell', entry: new URL('/remoteEntry.js', location.origin).href, type: 'module' }]);
const editor = await loadRemote('shell/permission-editor');

editor.mount(el, { fort: props.fort, service: 'combine' }); // `fort` from your own mount props
editor.unmount(el);
```

`service` is the name in your `/ui/health` manifest. The editor finds the base path itself. `mount` returns at once and loads the fort's build after that; unmounting or mounting again cancels it.

## Tests

The editor's own tests are in Pylon. Here, `src/lib/shared-ui.test.ts` runs Proto's cases for the manifest and tests the choice of a build, `src/access/access.test.tsx` the adapter, `e2e/access.spec.ts` the compiled copy, and `e2e/shared-ui.spec.ts` a delivered build in a browser, also with the shell as it ships (`SHELL_BUILT=1`).

`src/access/fixture.ts` has 960 people, 240 agents and 60 teams; every screen is tested with them. Version 122 in its history adds a group of all 1,200, for a long difference. Set `ACCESS_SHOTS=<dir>` when running `e2e/access.spec.ts` to save screenshots.
