# Verify a microfrontend in the shipped shell

The verifier opens an app's UI build in the production build of the WorkFort application's shell and goes through it as a user would. It writes a report, with screenshots, before anybody installs the app.

**A pass is a test result, not a permission.** It changes nothing about which apps may run in the shell's page (`web/shell/src/lib/page-trust.ts`), and gives an app no session, service API or desktop command.

## Run it

From a checkout of Scope:

```sh
mise run mfe-verify --bundle web/dist --manifest health.json --out /tmp/report
```

- `--bundle`: the folder that the app serves at `/ui/`, with `remoteEntry.js`
- `--manifest`: the app's answer to `GET /ui/health`, or its catalog entry. Its `name`, `label` and `route` are used; without a `route` it is `/<name>`
- `--out`: a new folder for `report.json` and `evidence/`

Each release also has the verifier with its shell as `workfort-mfe-verifier.tar.xz`. It needs Node 24 or later and the Chromium of its Playwright version:

```sh
node node_modules/playwright/cli.js install --with-deps chromium
node verifier/cli.ts run --shell shell --bundle … --manifest … --out …
```

| Exit status | Meaning |
|---|---|
| 0 | Passed |
| 1 | Failed: a fault that showed in every try |
| 2 | Inconclusive: not enough ran to tell. Not a pass |
| 3 | Nothing was verified, and there is no report |

## What it checks

Every check runs at 1440 × 900 and at 390 × 844, each starting in light and in dark: 44 cases, which an app can't change or skip.

| Check | Fails when |
|---|---|
| `mount` | The shell can't show the app, or its part of the page is blank |
| `horizontal_overflow` | The app is wider than its place in the page |
| `overlay_stacking` | The app covers the shell's top bar or its open app menu |
| `keyboard_focus` | Tab reaches none of the app's controls. An app that shows no control is inconclusive |
| `live_theme_switch` | The background doesn't follow a change in Settings, or a text has a contrast below 1.5:1 before or after it |
| `unmount` | The app stays, throws, or leaves elements in the page |
| `navigate_away_and_back` | The app doesn't show again |
| `deep_link` | The app doesn't open from a notification or from a link |
| `console_errors` | An error in the console, or one that nobody caught. Also any use of the [browser's storage](#browser-storage) |
| `network_errors` | The app asks for a file of its own that it doesn't have |
| `shared_packages` | The page has a second copy of `@voidable/ui` or `@voidable/theme` in any state in which the app shows: after it opens, after use, after the theme switch, after the way back, from a notification and from a link. If a state can't be measured, the check is inconclusive |

If anything isn't a pass, that profile runs a second time. Only a fault that shows both times is a failure; one that shows once is inconclusive.

### Browser storage

Nothing of an app may stay in the browser: keep it in the service's database. Any use of `localStorage`, `sessionStorage`, `indexedDB`, `caches`, `document.cookie` or `cookieStore`, also only to read or to look whether it is there, is a failure with the code `browser_storage`. It counts from the app's first script to the last page of the run, and in journeys. The message names the script, line and column of the first use of each.

- It belongs to `console_errors`, as `schema_version` 1 fixes the names of the checks, and to the journey that did it. An API without a fixture doesn't make it inconclusive.
- Catching the error, taking the value away again, a new frame or a worker doesn't hide it.
- What the shell's own files do isn't the app's.
- One read is allowed: Module Federation's runtime, which is in each app's build, looks for its debug switch `FEDERATION_DEBUG` in `localStorage`. It can't be turned off and stores nothing. The same code with another key is a failure.

These never change the result:

- `VERSION_WARNING`: the app asks for another version of `@voidable/ui` than the one that ran
- `COMPONENT_DIAGNOSTIC`: what `@voidable/ui/dev` says about the app. It runs in a page of its own, never in the measured one
- `VISUAL_SUGGESTION`, by its `code`:
  - `visual_change`: a picture that differs from the one of `--baseline`
  - `low_contrast`: a text that can be read but has less contrast than WCAG 2.1 asks for: 4.5:1, or 3:1 from 24 px, or from 18.66 px in bold. It is measured before and after the theme switch, and belongs to `live_theme_switch`. At most 10 for each scheme
  - `focus_not_visible`: a control that looks the same with and without the keyboard focus. Tab goes through up to 20 controls of the app, and each is compared with a picture from before. It belongs to `keyboard_focus`, with pictures of the first 5

Texts of disabled controls (`disabled` or `aria-disabled="true"`, also on an element around them) aren't measured for contrast. Neither are texts on a picture, a gradient or a half-transparent layer. The `log.json` of each case has all measurements.

`voidable check` needs the source of an app. The verifier gets a build, so the report always names `source` as not covered.

## Journeys and fixtures

The page is offline. An API request without a fixture gets a 404 and makes the report inconclusive, so an app that loads data needs fixtures. Put `mfe-verify.json` next to `remoteEntry.js`, and the answers in `mfe-verify/fixtures/`:

```json
{
  "version": 1,
  "fixtures": [
    { "path": "/api/v1/grants", "file": "grants.json" },
    { "path": "/api/v1/grants", "method": "POST", "status": 403, "file": "denied.json" }
  ],
  "journeys": [
    {
      "id": "new-grant",
      "steps": [
        { "action": "open", "route": "/grants" },
        { "action": "click", "target": { "role": "button", "name": "New grant" } },
        { "action": "expect_visible", "target": { "role": "dialog", "name": "New grant" } }
      ]
    }
  ]
}
```

- **Fixtures:** `path` is below the app's `apiBase`, or an `https://` address of storage. With a query it answers only that query, without one all of them. `method` is `GET`, `status` 200 and `content_type` `application/json` unless they say otherwise. At most 200. A WebSocket can't have one yet.
- **Steps:** `open` (`route` below the app's own), `click`, `fill` (`value`), `press` (`key`), `expect_visible` and `expect_hidden`. A `target` is `{"role", "name"}` or `{"text"}`. At most 20 journeys with 50 steps, each with at least one `expect_…`.
- Journeys run at 1440 px in light and at 390 px in dark. They add cases and never replace one of the suite.
- Use made-up data: the files are part of what you publish.

## For services that use the reports

The types are in Proto: `workfort.scope.v1` `MicrofrontendVerificationRequest`, `…Report` and `…Suite`. The rules for valid reports are at the top of `microfrontend_verification.proto`.

- **Suite:** each release has `workfort-mfe-verifier-suite.json`. Keep the ones you trust in your own configuration, by `suite_digest`. Never take one from a report.
- **Request:** `run --request FILE` measures the files and runs nothing if a digest differs. `cli.ts request` prints a request for files that you have.
- **Subject:** only `bundle_digest`. A request for a container image is refused, as its UI may be inside a program that has to run first.
- **Evidence:** upload `evidence/` to the store named by `--store`, with the same paths as keys. The report has no URL.
- **Untrusted text:** messages, selectors and routes in a report may come from the app. Show them as plain text.

### Try a proposed shell

Before the shell takes a new version of a dependency, run the same build in both shells:

```sh
node verifier/cli.ts run --shell current --out base …
node verifier/cli.ts run --shell proposed --channel candidate --baseline base --out next …
node verifier/cli.ts compare base next
```

`compare` lists what passed before and doesn't now:

| Line | Meaning | Exit status |
|---|---|---|
| `regression` | The case fails now | 1 |
| `target not found` | A journey fails only because nothing on the page matches the `target` of a step, such as after a change of a role or name. Look whether the app or the journey is out of date | 2, without a regression |
| `no answer` | The case is inconclusive or didn't run | 2, without a regression |

It exits with 0 if there are none of these. A journey that also has an error in the console is a regression. Use the same verifier for both: it refuses to compare reports of different suites.

## Isolation

The verifier measures from outside the app's page: a separate JavaScript world, the requests it answers itself, the scripts that the browser parsed, and screenshots. An app that changes the page's functions doesn't change the result. Chromium's sandbox is on, and the browser gets none of the environment's other variables.

That is no border for hostile code. Run a build that you don't trust, such as a private draft or an external pull request, only in an isolated job without network, credentials or a real fort.

An app can keep an error out of the console by catching it. The verifier can't report what an app hides that way, except a use of the browser's storage.
