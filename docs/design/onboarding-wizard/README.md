# Local WorkFort onboarding wizard: mock-ups

Static mock-ups for Kaz to approve the look. No app code, fake data, no network requests.

## See it move

Needs `pnpm install` once in `web/shell` (for `@voidable/ui`, `@voidable/theme` and Playwright). From the repo root:

```sh
node docs/design/onboarding-wizard/preview.mjs
```

It prints the address to open. Click through; **Back** goes back.

- `?screen=<name>` opens one screen: `welcome`, `provider`, `connect-key`, `connect-download`, `connect-copilot`,
  `connect-claude`, `connect-local`, `connect-local-found`, `starting`, `ready`, `fix-network`.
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
