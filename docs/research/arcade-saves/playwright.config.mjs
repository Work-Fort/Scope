// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from '@playwright/test';

// Firefox turns WebGL off without a GPU; the tests may use the software one.
const firefoxUserPrefs = { 'webgl.force-enabled': true };

export default defineConfig({
  testDir: 'tests',
  fullyParallel: true,
  workers: Number(process.env.WORKERS ?? 3),
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: 'list',
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox', launchOptions: { firefoxUserPrefs } } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: { command: 'node server.mjs', url: 'http://127.0.0.1:4180/healthz', stdout: 'ignore' },
});
