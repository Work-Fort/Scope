// SPDX-License-Identifier: Apache-2.0
/**
 * A computer that a Fort manages: "This computer" in Settings > Forts with the app's commands mocked, and the app's own
 * windows to enroll it and for the notice before a restart as they are served: the shell's production build under the
 * approval windows' policy.
 *
 * Set `SCREENSHOT_DIR` to also save the screens.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, installHostMock, ShellHarness } from './harness';
import { saveSettings } from './settings';

const POLICY = /const approvalCSP = ([^\n]*\n[^\n]*\n[^\n]*)/
  .exec(readFileSync(join(import.meta.dirname, '../../../go/scope/internal/loopback/loopback.go'), 'utf8'))![1]
  .replace(/"\s*\+\s*"|"/g, '').trim();
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

let server: Server;
let origin: string;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    res.setHeader('Content-Security-Policy', POLICY);
    if (!/^\/(enroll-computer\.html|restart-notice\.html|remoteEntry\.js|assets\/[\w.-]+)$/.test(path)) return void res.writeHead(404).end();
    res.setHeader('Content-Type', TYPES[extname(path)] ?? 'application/octet-stream');
    res.end(readFileSync(join(process.env.PRODUCTION_SHELL_DIR!, path)));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://localhost:${(server.address() as AddressInfo).port}/`;
});
test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SCREENSHOT_DIR) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png` });
}
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as any).__host.calls.filter((x: any) => x.cmd === c).map((x: any) => x.args), cmd);

/** Opens a window of the app. `answers` are commands with what they say, one after the other; the last one stays. */
async function openWindow(page: Page, file: string, size: { width: number; height: number }, answers: Record<string, unknown[]>): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.addInitScript(installHostMock);
  await page.addInitScript((all) => {
    const { commands } = (window as any).__host;
    for (const [name, list] of Object.entries(all)) commands[name] = () => (list.length > 1 ? list.shift() : list[0] === 'never' ? new Promise(() => {}) : list[0]);
  }, answers);
  if (page.viewportSize()!.width > size.width) await page.setViewportSize(size);
  await page.goto(origin + file);
  return problems;
}

const dialog = (page: Page) => page.locator('void-dialog.settings');
async function openForts(page: Page, scheme: string, status: object): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  await page.addInitScript((status) => {
    const w = window as any;
    w.__WORKFORT_HOST__.capabilities.push('this_computer_status', 'add_fort', 'rename_fort', 'remove_fort', 'check_fort');
    w.__status = status;
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    Object.assign(w.__host.commands, {
      this_computer_status: () => w.__status,
      this_computer_enroll_open: () => null,
      check_fort: () => ({ reachable: true }),
      this_computer_details: () => ({ fort_name: 'home', name: 'kitchen-laptop', type: 'Laptops', no_type: false, enrolled_at: ago(1440), last_contact_at: ago(1) }),
    });
  }, status);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await dialog(page).locator('void-tabs-trigger[value="forts"]').click();
  await dialog(page).locator('[data-this-computer]').scrollIntoViewIfNeeded();
}

for (const [size, viewport] of [['wide', { width: 1440, height: 900 }], ['narrow', { width: 390, height: 844 }]] as const) {
  for (const scheme of ['dark', 'light'] as const) {
    test.describe(`${size}, ${scheme}`, () => {
      test.use({ viewport });
      const name = (what: string) => `${what}-${size}-${scheme}`;

      test('this computer, before and after', async ({ page }) => {
        await openForts(page, scheme, { state: 'not_managed', can_enroll: true });
        const row = dialog(page).locator('[data-this-computer]');
        await expect(row).toContainText('No Fort controls this computer.');
        // The words stay next to their icon, however wide the row is.
        const gap = await row.evaluate((r) => r.querySelector('void-row-text')!.getBoundingClientRect().left - r.querySelector('svg')!.getBoundingClientRect().right);
        expect(gap).toBeLessThan(24);
        await shot(page, name('computer-before'));
        await row.getByRole('button', { name: 'Enroll…' }).click();
        await expect.poll(() => calls(page, 'this_computer_enroll_open')).toHaveLength(1);

        const becomes = (status: object) => page.evaluate((s) => {
          (window as any).__status = s;
          (window as any).__host.emit('workfort://this-computer', null);
        }, status);
        await becomes({ state: 'managed', fort_name: 'home', can_enroll: false });
        await expect(row).toContainText('Only home can release it.');
        await shot(page, name('computer-after'));
        await row.getByRole('button', { name: 'Details…' }).click();
        await expect(page.locator('[data-fact="Name in Devices"]')).toHaveText('kitchen-laptop');
        await shot(page, name('computer-details'));
        await page.locator('[data-dialog=this-computer]').getByRole('button', { name: 'Close' }).last().click();

        await becomes({ state: 'unsupported', can_enroll: false });
        await expect(row).toContainText('Linux only for now');
        await expect(row.getByRole('button')).toHaveCount(0);
        await shot(page, name('computer-not-linux'));
        await becomes({ state: 'not_managed', can_enroll: false });
        await expect(row).toContainText('None of your Forts has Devices.');
        await shot(page, name('computer-no-devices'));
      });

      test('the window to enroll', async ({ page }) => {
        // As enrollWidth and enrollHeight in go/scope/cmd/scope-desktop/thiscomputer.go.
        const problems = await openWindow(page, 'enroll-computer.html', { width: 540, height: 410 }, {
          enroll_window_state: [{ theme: scheme, forts: [{ id: 'home', name: 'Home Fort' }, { id: 'work', name: 'Production' }] }],
          enroll_window_enroll: [{ result: 'needs_code' }, { result: 'bad_code' }, { result: 'no_password' }, { result: 'unreachable' }, { result: 'checking' }],
          enroll_window_wait: ['never'],
        });
        await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
        await expect(page).toHaveTitle('Enroll this computer - WorkFort');
        await expect(page.getByRole('combobox', { name: 'Fort' })).toBeVisible();
        const go = page.locator('[data-action=enroll]');
        // At its own size the window shows every state whole, problems too.
        const fits = async () => {
          if (size === 'wide') await expect.poll(() => page.locator('.enroll-window__body').evaluate((b) => b.scrollHeight - b.clientHeight)).toBe(0);
        };
        await fits();
        await shot(page, name('enroll'));
        await go.click();
        const code = page.getByRole('textbox', { name: 'Code from an admin' });
        await expect(code).toBeFocused();
        await fits();
        await shot(page, name('enroll-code'));
        await go.click();
        await expect(page.getByText('Enter the code.')).toBeVisible();
        await fits();
        await shot(page, name('enroll-no-code'));
        await code.fill('7K3M-9QWX-2RTB');
        await code.press('Enter');
        await expect(page.getByText("This code doesn't work. Check it, or ask for a new one.")).toBeVisible();
        await fits();
        await shot(page, name('enroll-wrong-code'));
        await code.fill('7K3M-9QWX-2RTC');
        await go.click();
        await expect(page.getByRole('alert').filter({ hasText: 'Not enrolled. The admin password is needed.' })).toBeVisible();
        await fits();
        await shot(page, name('enroll-no-password'));
        await go.click();
        await expect(go).toHaveText('Try again');
        await fits();
        await shot(page, name('enroll-no-connection'));
        await go.click();
        await expect(page.getByRole('status').filter({ hasText: 'Checking…' })).toBeVisible();
        if (size === 'wide') await expect(page.getByRole('button', { name: 'Close' })).toBeVisible();
        await fits();
        await shot(page, name('enroll-checking'));
        expect(await calls(page, 'enroll_window_enroll')).toEqual([
          { fort: 'home', code: '' }, { fort: 'home', code: '7K3M-9QWX-2RTB' }, ...Array(3).fill({ fort: 'home', code: '7K3M-9QWX-2RTC' }),
        ]);
        // Everything fits, without scrolling sideways.
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        expect(problems).toEqual([]);
      });

      test('the notice before a restart', async ({ page }) => {
        const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).toISOString();
        const normal = {
          fort_name: 'Home Fort', reason: 'Needed for a security update.', at: at(4, 18), urgent: false, until: at(5, 18),
          later: [{ hours: 4, until: at(4, 18, 30) }, { hours: 0, until: at(5, 18) }],
        };
        await page.clock.install({ time: new Date(2027, 0, 4, 14, 30) });
        const size = { width: 440, height: 190 }; // noticeWidth, noticeHeight
        const problems = await openWindow(page, 'restart-notice.html', size, {
          restart_notice_state: [{ theme: scheme, notice: normal }], restart_notice_now: [null], restart_notice_cancel: [null], restart_notice_later: [null], restart_notice_fit: [null],
        });
        await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
        const becomes = (notice: object) => page.evaluate((state) => {
          const w = window as any;
          w.__host.commands.restart_notice_state = () => state;
          w.__host.emit('workfort://restart-notice', null);
        }, { theme: scheme, notice });
        const heading = page.getByRole('status');
        const snap = async (what: string) => {
          await page.clock.runFor(1000);
          // The app makes the window as high as its content.
          const content = await page.evaluate(() => Math.ceil(document.querySelector('main')!.offsetHeight));
          await expect.poll(async () => (await calls(page, 'restart_notice_fit')).at(-1)).toEqual({ height: content });
          await page.setViewportSize({ width: page.viewportSize()!.width, height: content });
          await page.clock.runFor(1000);
          if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name(what)}.png` });
        };
        await expect(heading).toHaveText('Restart today at 6:00 PM');
        await expect(page.locator('[data-limit]')).toHaveText('You can wait until tomorrow, 6:00 PM.');
        await snap('notice-normal');
        await page.getByRole('button', { name: 'Later…' }).click();
        await page.clock.runFor(1000);
        await expect(page.getByRole('menuitem')).toHaveText(['In 4 hours', 'Tomorrow, 6:00 PM']);
        // All of them can be reached in this small window.
        for (const item of await page.getByRole('menuitem').all()) await expect(item).toBeInViewport({ ratio: 1 });
        await snap('notice-later');
        await page.getByRole('menuitem', { name: 'Tomorrow, 6:00 PM' }).click();
        await expect.poll(() => calls(page, 'restart_notice_later')).toEqual([{ until: at(5, 18) }]);
        await becomes({ ...normal, at: at(5, 18), later: [] });
        await expect(heading).toHaveText('Restart tomorrow at 6:00 PM');
        await expect(page.getByRole('button')).toHaveText(['Restart now']);
        await snap('notice-after-later');

        const urgent = { fort_name: 'Home Fort', reason: 'Urgent security update.', at: at(4, 14, 45), urgent: true, later: [] };
        await becomes(urgent);
        await expect(heading).toHaveText('Restart in 15 minutes');
        await expect(page.locator('[data-limit]')).toHaveText('This one cannot wait.');
        await expect(page.getByRole('button')).toHaveText(['Restart now']);
        await snap('notice-urgent');
        await page.getByRole('button', { name: 'Restart now' }).click();
        await expect.poll(() => calls(page, 'restart_notice_now')).toHaveLength(1);
        await becomes({ ...urgent, restarting: at(4, 14, 31) });
        await expect(heading).toHaveText('Restart in 1 minute');
        await expect(page.getByRole('button')).toHaveText(['Cancel']);
        await snap('notice-restart-now');
        await page.getByRole('button', { name: 'Cancel' }).click();
        await expect.poll(() => calls(page, 'restart_notice_cancel')).toHaveLength(1);
        expect(problems).toEqual([]);
      });
    });
  }
}
