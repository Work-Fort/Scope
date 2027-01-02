# Local WorkFort onboarding wizard: mock-ups

Static mock-ups for Kaz to approve the look. No app code, fake data, no network requests.

The first screens have changed since: the app now has "Run Locally" and "New or Existing Fort" on `welcome`, and the
screens `local-choice` and `fort-choice` (see [local mode](../../local-mode-design.md#ui)). The mock-ups still show the
old `welcome`.

## See it move

Needs `pnpm install` once in `web/shell` (for `@voidable/ui`, `@voidable/theme` and Playwright). From the repo root:

```sh
node docs/design/onboarding-wizard/preview.mjs
```

It prints the address to open. Click through; **Back** goes back.

OpenAI, Antigravity and Claude open **How do you want to connect?**: **Subscription** goes to the sign-in screen
(`connect-download`, or `connect-claude` for Claude) and **API key** to `connect-key`. GitHub Copilot goes straight to
its sign-in screen; Local or compatible model to `connect-local`.

- `?screen=<name>` opens one screen: `welcome`, `provider`, `connect-method-openai`, `connect-method-antigravity`,
  `connect-method-claude`, `connect-key`, `connect-download`, `connect-copilot`, `connect-claude`, `connect-local`, `connect-local-found`, `starting`, `ready`, `fix-network`, `proxy`.
- `?scheme=light` or `?scheme=dark` (default) sets the colours.
- A recording of the main path is in `screenshots/flow-dark.webm`.
- "Connect to a team fort…" does nothing here. **Download & Sign In** leads to `starting`; `fix-network` is reached
  with `?screen=fix-network`, and **Try again** there slides forward to `starting`.

## Retake the screenshots, recording and checks

Needs Chromium: `pnpm --dir web/shell exec playwright install chromium`.

```sh
node docs/design/onboarding-wizard/screenshots.mjs   # PNGs in screenshots/
node docs/design/onboarding-wizard/recording.mjs     # screenshots/flow-dark.webm
node docs/design/onboarding-wizard/check.mjs         # click-through; fails on a wrong step or a console error
```

PNGs are `<screen>-<dark|light>.png` at 1280x800; `welcome`, `provider` and `connect-key` also `-narrow` at 390x844.

## Screens of the real app

`screenshots/app/` holds the screens of the wizard built in `web/shell` (`components/onboarding-wizard.tsx`), taken from the
real app code with the Tauri commands and Flow replaced by fakes, dark and light (`welcome`, `provider` and `connect-key`
also at 390 px). They follow the app's own type scale and colour theme, so sizes and the accent colour differ slightly from
the mock-ups above. They were taken with a root font size of 87.5%, which is 100% since Voidable 0.95.0. Retake them from `web/shell`:

```sh
mkdir -p ../../docs/design/onboarding-wizard/screenshots/app
ONBOARDING_SCREENSHOTS=$PWD/../../docs/design/onboarding-wizard/screenshots/app pnpm exec playwright test e2e/onboarding-wizard.spec.ts --project chromium
```
