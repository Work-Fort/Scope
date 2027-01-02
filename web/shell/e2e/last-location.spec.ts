// SPDX-License-Identifier: Apache-2.0
/**
 * Last shallow location across restarts (#scope#1164): the shell reopens the
 * last service and Sharkfin `?channel=` on a cold start at `/`, never replays a
 * one-shot `seq` / `message_id`, and a notification route overrides the saved
 * location once without becoming sticky.
 */
import { expect, test } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness, type Mode } from './harness';
import { saveSettings, savedJson } from './settings';

const MODES: Mode[] = ['web', 'desktop'];
const STORAGE_KEY = 'wf-last-location-v1';

for (const mode of MODES) {
  test.describe(`${mode}`, () => {
    let h: ShellHarness;

    test.beforeEach(async ({ page }) => {
      h = new ShellHarness(page, mode);
      await h.install();
    });

    test('restart at / restores the last service and channel without replaying the jump', async ({ page }) => {
      await page.goto(`${CHAT_PATH}?channel=A&seq=95`);
      await h.waitForShell();
      await h.waitForRemote('A');
      await expect(page.locator('.synthetic-remote #msg-95')).toHaveClass(/highlighted/);
      await expect
        .poll(() => savedJson(page, STORAGE_KEY))
        .toMatchObject({ version: 1, lastFort: FORT, perFort: { [FORT]: '/chat?channel=A' } });

      // Cold start: the app always opens at `/`.
      await page.goto('/');
      await h.waitForShell();
      await h.waitForRemote('A');
      expect(await page.evaluate(() => window.location.pathname + window.location.search)).toBe(`${CHAT_PATH}?channel=A`);
      await expect(page.locator('.synthetic-remote .highlighted')).toHaveCount(0);
      const s = await h.snapshot();
      expect(s.mounts).toBe(1);
    });

    test('restores a non-chat service (status) too', async ({ page }) => {
      await page.goto(`/forts/${FORT}/status`);
      await h.waitForShell();
      await expect
        .poll(() => savedJson(page, STORAGE_KEY).perFort)
        .toEqual({ [FORT]: '/status' });

      await page.goto('/');
      await h.waitForShell();
      await expect.poll(() => page.evaluate(() => window.location.pathname)).toBe(`/forts/${FORT}/status`);
      expect(await page.evaluate(() => (window as any).__syntheticRemote?.mounts ?? 0)).toBe(0);
    });

    test('a notification route overrides the saved location once and is not sticky', async ({ page }) => {
      await page.goto(`${CHAT_PATH}?channel=A`);
      await h.waitForShell();
      await h.waitForRemote('A');

      await h.openRoute('/chat?channel=C&seq=7');
      await h.waitForRemote('C');
      await expect(page.locator('.synthetic-remote #msg-7')).toHaveClass(/highlighted/);
      await expect.poll(() => page.evaluate(() => window.location.search)).toBe('?channel=C');

      await page.goto('/');
      await h.waitForShell();
      await h.waitForRemote('C');
      expect(await page.evaluate(() => window.location.search)).toBe('?channel=C');
      // The jump to message 7 is not replayed.
      await expect(page.locator('.synthetic-remote .highlighted')).toHaveCount(0);
    });

    if (mode === 'desktop') {
      test('the crash-safe file restores the location when the settings lost the write', async ({ page }) => {
        await page.goto(`${CHAT_PATH}?channel=B`);
        await h.waitForShell();
        await h.waitForRemote('B');
        await expect
          .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('__mock_last_location_file') ?? 'null')?.perFort))
          .toEqual({ [FORT]: '/chat?channel=B' });

        // A hard exit before the last request arrived. The page that leaves must not send it again.
        await page.goto('about:blank');
        (await saveSettings(page)).delete(STORAGE_KEY);
        await page.goto('/');
        await h.waitForShell();
        await h.waitForRemote('B');
        expect(await page.evaluate(() => window.location.search)).toBe('?channel=B');
      });
    }
  });
}
