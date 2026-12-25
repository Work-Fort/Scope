// SPDX-License-Identifier: Apache-2.0
/**
 * Desktop and iOS downloads in the top bar, with the Tauri IPC mocked: Rust
 * (`media_download/in_app.rs`) lists downloads and reports changes; the shell
 * shows an indicator with a popover.
 *
 * Set `SCREENSHOT_DIR` to also save the bar and the open popover (desktop and
 * phone) in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const item = (id: number, over: object = {}) => ({
  id, name: 'WorkFort-demo-recording.mp4', state: 'running', downloaded: 142_000_000, total: 424_000_000,
  bytes_per_sec: 18_400_000, path: null, reason: null, retryable: false, ...over,
});
const RUNNING = item(4);
const UNKNOWN = item(5, { name: 'export.tar.gz', total: null, downloaded: 9_300_000, bytes_per_sec: 1_200_000 });
const FINISHED = item(3, { name: 'release-notes.pdf', state: 'finished', bytes_per_sec: null, path: '/home/me/Downloads/release-notes.pdf' });
const FAILED = item(2, { name: 'workfort-tester.apk', state: 'failed', bytes_per_sec: null, reason: 'Network error', retryable: true });
const EXPIRED = item(1, { name: 'old-screenshot.png', state: 'failed', bytes_per_sec: null, reason: 'Link expired' });

/** Stands in for Rust's list: the commands change it and send the event. */
function mockDownloads(initial: unknown[]): void {
  const w = window as any;
  let revision = 1;
  let list = initial as any[];
  w.__setDownloads = (next: any[]) => {
    list = next;
    revision += 1;
    w.__tauriEmit('workfort://media-download', { revision, downloads: list });
  };
  const change = (id: number, over: object) => w.__setDownloads(list.map((d) => (d.id === id ? { ...d, ...over } : d)));
  w.__tauriCommands = {
    list_media_downloads: () => ({ revision, downloads: list }),
    cancel_media_download: ({ id }: any) => (change(id, { state: 'cancelled', bytes_per_sec: null }), true),
    retry_media_download: ({ id }: any) => (change(id, { id: id + 100, state: 'running', reason: null }), true),
    dismiss_media_download: ({ id }: any) => (w.__setDownloads(list.filter((d) => d.id !== id)), true),
    reveal_media_download: () => null,
  };
}

async function openShell(page: Page, downloads: unknown[], scheme: 'light' | 'dark' = 'dark'): Promise<void> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'tauri');
  await h.install();
  await page.addInitScript(mockDownloads, downloads);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
}

const trigger = (page: Page) => page.locator('.download-indicator');
const row = (page: Page, name: string) => page.locator('.download-item', { hasText: name });
const button = (page: Page, name: string, label: string) => row(page, name).locator('void-button', { hasText: label });
const setDownloads = (page: Page, list: unknown[]) => page.evaluate((l) => (window as any).__setDownloads(l), list);

test.use({ viewport: { width: 1280, height: 800 } });

test('is absent when idle, appears with a download and follows it', async ({ page }) => {
  await openShell(page, []);
  await expect(trigger(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__tauriListening('workfort://media-download'))).toBe(true);

  await setDownloads(page, [UNKNOWN]);
  await expect(trigger(page)).toBeVisible();
  await trigger(page).click();
  const progress = page.locator('.download-item void-progress');
  await expect(progress).toBeVisible();
  await expect(row(page, 'export.tar.gz')).toContainText('9.3 MB • 1.2 MB/s');
  expect(await progress.evaluate((el: any) => el.indeterminate)).toBe(true);

  // The popover stays open while its rows change.
  await setDownloads(page, [RUNNING]);
  await expect(row(page, RUNNING.name)).toContainText('33% • 142 MB / 424 MB • 18.4 MB/s');
  await expect(trigger(page).locator('void-badge')).toHaveText('33%');
  await setDownloads(page, [item(4, { bytes_per_sec: null })]);
  await expect(row(page, RUNNING.name).locator('.download-item__status')).toHaveText('33% • 142 MB / 424 MB');

  await button(page, RUNNING.name, 'Cancel').click();
  await expect(row(page, RUNNING.name)).toContainText('Cancelled');
  await button(page, RUNNING.name, 'Dismiss').click();
  await expect(trigger(page)).toHaveCount(0);
});

test('a reloaded shell offers Retry, Show in folder, Dismiss and Clear finished', async ({ page }) => {
  await openShell(page, [RUNNING, FINISHED, FAILED, EXPIRED]);
  await trigger(page).click();
  await expect(page.locator('.download-item__name')).toHaveText([RUNNING, FINISHED, FAILED, EXPIRED].map((d) => d.name));
  await expect(row(page, EXPIRED.name)).toContainText('Download failed: Link expired');
  await expect(button(page, EXPIRED.name, 'Retry')).toHaveCount(0);

  await button(page, FINISHED.name, 'Show in folder').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__tauriCalls.filter((c: any) => c.cmd === 'reveal_media_download').map((c: any) => c.args)))
    .toEqual([{ id: FINISHED.id }]);

  await button(page, FAILED.name, 'Retry').click();
  await expect(button(page, FAILED.name, 'Cancel')).toBeVisible();
  await button(page, EXPIRED.name, 'Dismiss').click();
  await expect(row(page, EXPIRED.name)).toHaveCount(0);

  await page.locator('.downloads-dropdown void-button', { hasText: 'Clear finished' }).click();
  await expect(page.locator('.download-item__name')).toHaveText([RUNNING.name, FAILED.name]);
  await expect(page.locator('void-button', { hasText: 'Clear finished' })).toHaveCount(0);
});

test.describe('on an iPhone', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`fits, without Show in folder (${scheme})`, async ({ page }, info) => {
      const long = item(5, { name: `${'a-very-long-file-name-'.repeat(8)}.zip`, total: 4_240_000_000, downloaded: 1_420_000_000 });
      await openShell(page, [], scheme);
      await expect.poll(() => page.evaluate(() => (window as any).__tauriListening('workfort://media-download'))).toBe(true);
      await setDownloads(page, [long, RUNNING, FINISHED, FAILED]);
      await trigger(page).click();
      await expect(row(page, FINISHED.name)).toContainText('Saved to Files');
      await expect(button(page, FINISHED.name, 'Dismiss')).toBeVisible();
      await expect(button(page, FAILED.name, 'Retry')).toBeVisible();
      await expect(page.locator('void-button', { hasText: 'Show in folder' })).toHaveCount(0);
      // Let the opening animation finish.
      await page.waitForTimeout(800);

      const box = (await page.locator('.downloads-dropdown').boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(8);
      expect(box.x + box.width).toBeLessThanOrEqual(390 - 8);
      const overflow = await page.evaluate(() =>
        [document.documentElement, ...document.querySelectorAll('.downloads-dropdown, .download-item, .download-item__actions, void-nav-bar')]
          .filter((el) => el.scrollWidth > el.clientWidth)
          .map((el) => `${el.tagName}.${el.className}`));
      expect(overflow).toEqual([]);

      await setDownloads(page, [RUNNING, FINISHED, FAILED]);
      await expect(page.locator('.download-item')).toHaveCount(3);
      const dir = process.env.SCREENSHOT_DIR;
      if (dir) await page.screenshot({ path: `${dir}/downloads-phone-${scheme}-${info.project.name}.png` });
    });
  }
});

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }, info) => {
    const dir = process.env.SCREENSHOT_DIR;
    test.skip(!dir, 'SCREENSHOT_DIR not set');
    const name = (part: string) => `${dir}/downloads-${part}-${scheme}-${info.project.name}.png`;
    await openShell(page, [RUNNING, FINISHED, FAILED], scheme);
    await expect(trigger(page)).toBeVisible();
    await page.screenshot({ path: name('bar'), clip: { x: 880, y: 0, width: 400, height: 56 } });
    await trigger(page).click();
    await expect(row(page, FAILED.name)).toBeVisible();
    // Let the opening animation finish.
    await page.waitForTimeout(800);
    await page.screenshot({ path: name('popover') });
  });
}
