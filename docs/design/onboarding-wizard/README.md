# Local WorkFort onboarding wizard: mock-ups

Static mock-ups for Kaz to approve the look. No app code, fake data, no network requests.

## Open the page

Needs `pnpm install` once in `web/shell` (for `@voidable/ui` and `@voidable/theme`). From the repo root:

```sh
node docs/design/onboarding-wizard/screenshots.mjs   # takes the screenshots
```

To browse the page by hand, serve the repo root with Vite using the same aliases as `screenshots.mjs`, then open
`/docs/design/onboarding-wizard/index.html`.

- `?screen=<name>` opens one screen: `welcome`, `provider`, `connect-key`, `connect-download`, `connect-claude`,
  `connect-local`, `connect-local-found`, `starting`, `ready`, `fix-network`.
- `?scheme=light` or `?scheme=dark` (default) sets the colours.
- Click a provider row to go forward, **Back** to go back. "Skip for now" and **Next** on the key screen lead to
  `ready`; `starting` and `fix-network` are reached with `?screen=`.

## Retake the screenshots

```sh
node docs/design/onboarding-wizard/screenshots.mjs
```

Needs Chromium: `pnpm --dir web/shell exec playwright install chromium`. PNGs go to `screenshots/`
(`<screen>-<dark|light>.png` at 1280x800; `welcome`, `provider`, `connect-key` also `-narrow` at 390x844).
