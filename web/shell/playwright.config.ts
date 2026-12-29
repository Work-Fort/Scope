// SPDX-License-Identifier: Apache-2.0
import { defineConfig, devices } from '@playwright/test';

/** `SHELL_BUILT=1`: the shell as it ships, not the dev server's. Module Federation differs between the two. */
const BUILT = process.env.SHELL_BUILT === '1';
const PORT = BUILT ? 5175 : 5174;
const serve = `pnpm exec vite ${BUILT ? 'preview ' : ''}--port ${PORT} --strictPort`;

// Real-browser tests of the shell (`e2e/`): the Vite dev server runs the real
// app; the specs stub the backend and the service micro-UIs.
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/build-shell.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // No retries: a stability test that passes on retry hides real churn.
  retries: 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 60_000,
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: BUILT ? `pnpm exec vite build && ${serve}` : serve,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // CI's shallow checkout has no tags, so `git describe` yields a bare SHA
    // that parses as no version; pin one so version-gated UI is deterministic.
    env: {
      ...process.env,
      SCOPE_VERSION: process.env.SCOPE_VERSION?.trim() || 'v0.37.0',
    },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
