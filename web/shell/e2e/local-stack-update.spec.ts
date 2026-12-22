// SPDX-License-Identifier: Apache-2.0
/**
 * Local WorkFort stack & runtime updates (#scope#1356), in the desktop shell
 * with the Tauri IPC mocked: `get_local_stack_updates` reports outdated
 * containers; the shell shows a floating card, "Update containers" opens
 * Settings › Local WorkFort, asks before interrupting a running agent, and
 * shows per-step progress until the stack is current.
 *
 * Set `SCREENSHOT_DIR` to also save the card and the Settings view in both
 * colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { stackUpdates, upToDate } from '../src/lib/local-stack.fixture';

const STALE = stackUpdates();
const CURRENT = upToDate();
const WORKERS = [{ name: 'workfort-adjutant-wi_42', work_item: 'wi_42', image: 'ghcr.io/work-fort/adjutant-acp:v0.58.0' }];

/** Answers the update manager's commands on top of the harness's IPC mock. */
function mockStackUpdates(data: { stale: unknown; current: unknown; workers: unknown[] }): void {
  const w = window as any;
  const internals = w.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  w.__stackApplied = [] as boolean[];
  let state: any = data.stale;
  const progress = (step: string, status: string, message: string) =>
    w.__tauriEmit('local://update-progress', { step, status, message });
  internals.invoke = async (cmd: string, args: any) => {
    switch (cmd) {
      case 'get_local_stack_updates':
        return state;
      case 'apply_local_stack_updates': {
        w.__stackApplied.push(Boolean(args.allowActiveWorkers));
        progress('check', 'done', 'Updates found');
        if (!args.allowActiveWorkers) {
          progress('workers', 'waiting', '1 agent is running; confirm to update anyway, or wait');
          return { status: 'needs_confirmation', updated: [], warnings: [], updates: { ...state, active_workers: data.workers } };
        }
        progress('workers', 'done', 'Updating although 1 agent is running');
        progress('pull', 'done', 'Images downloaded');
        progress('tools', 'done', 'Agent tools are current');
        progress('recreate', 'running', 'Updating Hive');
        await new Promise<void>((resolve) => (w.__finishStackUpdate = resolve));
        progress('recreate', 'done', 'Combine updated');
        progress('health', 'done', 'combine is healthy');
        progress('prune', 'done', 'Removed 3 superseded image(s)');
        progress('done', 'done', 'Local WorkFort is up to date');
        state = data.current;
        return { status: 'updated', updated: ['hive', 'flow', 'adjutant-acp'], warnings: [], updates: state };
      }
      default:
        return invoke(cmd, args);
    }
  };
}

const card = (page: Page) => page.locator('.shell-banners > void-banner', { hasText: 'Local WorkFort' });

async function openShell(page: Page, scheme: 'light' | 'dark' = 'dark', setup?: () => Promise<void>): Promise<ShellHarness> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  await page.clock.install();
  const h = new ShellHarness(page, 'tauri');
  await h.install();
  await setup?.();
  await page.addInitScript(mockStackUpdates, { stale: STALE, current: CURRENT, workers: WORKERS });
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  // The shell checks a few seconds after start.
  await page.clock.fastForward(9000);
  return h;
}

test.use({ viewport: { width: 1280, height: 860 } });

test('the card leads to a confirmed update with per-step progress', async ({ page }) => {
  await openShell(page);
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText('3 Local WorkFort updates are ready');
  await expect(card(page)).toContainText('Hive v0.41.0 → v0.42.0');

  await card(page).getByText('Update containers').click();
  await expect(page.locator('[data-local-stack]').first()).toBeVisible();
  const hive = page.locator('[data-local-stack-component="hive"]');
  await expect(hive.locator('[data-local-stack-version="current"]')).toHaveText('v0.41.0');
  await expect(hive.locator('[data-local-stack-version="target"]')).toHaveText('v0.42.0');

  // An agent is working: nothing happens until the user confirms.
  const confirm = page.locator('[data-local-stack-confirm]');
  await expect(confirm).toContainText('wi_42');
  await expect(card(page)).toHaveCount(0);
  await confirm.getByText('Update anyway').click();

  await expect(page.locator('[data-local-stack-step="recreate"]')).toHaveAttribute('data-status', 'running');
  await expect(page.locator('[data-local-stack-step="pull"]')).toHaveAttribute('data-status', 'done');
  await page.evaluate(() => (window as any).__finishStackUpdate());
  await expect(page.locator('[data-local-stack-step="prune"]')).toHaveAttribute('data-status', 'done');
  await expect(hive.locator('[data-local-stack-badge]')).toHaveText('Up to date');
  await expect(page.locator('[data-local-stack="status"]')).toContainText('Everything is up to date');
  expect(await page.evaluate(() => (window as any).__stackApplied)).toEqual([false, true]);
});

test('the card still appears when an outdated service UI throws at mount', async ({ page }) => {
  // A UI that needs a share this shell no longer provides, as Sharkfin before
  // v0.132.1 does. An uncaught mount error would halt the whole shell.
  await openShell(page, 'dark', async () => {
    await page.route(
      (url) => url.pathname === '/forts/home/api/chat/ui/remoteEntry.js',
      (route) =>
        route.fulfill({
          contentType: 'text/javascript',
          body: `
            const mod = {
              manifest: { name: 'chat', label: 'Chat', route: '/chat', display: 'nav' },
              mount() { throw new TypeError('getAuthClient is not a function'); },
              unmount() {},
            };
            export const init = () => {};
            export const get = async () => () => mod;
          `,
        }),
    );
  });
  await expect(page.locator('void-error-fallback')).toContainText('Chat is unavailable');
  await card(page).getByText('Update containers').click();
  await expect(page.locator('[data-local-stack-confirm]')).toContainText('wi_42');
});

test('closing the card keeps it away for that set of updates', async ({ page }) => {
  await openShell(page);
  await expect(card(page)).toBeVisible();
  await card(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(card(page)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('wf-local-stack-update-dismissed'))).toBe('f00d');
});

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    const dir = process.env.SCREENSHOT_DIR;
    test.skip(!dir, 'SCREENSHOT_DIR not set');
    await openShell(page, scheme);
    await expect(card(page)).toBeVisible();
    await page.clock.runFor(1000);
    await card(page).screenshot({ path: `${dir}/local-stack-card-${scheme}.png` });
    await page.screenshot({ path: `${dir}/local-stack-card-page-${scheme}.png` });

    await card(page).getByText('Update containers').click();
    await expect(page.locator('[data-local-stack-confirm]')).toBeVisible();
    await page.clock.runFor(1000);
    await page.screenshot({ path: `${dir}/local-stack-settings-confirm-${scheme}.png` });

    await page.locator('[data-local-stack="confirm"]').click();
    await expect(page.locator('[data-local-stack-step="recreate"]')).toHaveAttribute('data-status', 'running');
    await page.clock.runFor(500);
    await page.screenshot({ path: `${dir}/local-stack-settings-progress-${scheme}.png` });
  });
}
