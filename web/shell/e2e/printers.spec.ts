// SPDX-License-Identifier: Apache-2.0
/**
 * 3D printers in the desktop app: the section in Settings > General with the app's commands
 * mocked, and the app's own window as it is served: the shell's production build under the
 * approval windows' policy.
 *
 * Set `SCREENSHOT_DIR` to also save the screens in both colour schemes.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, installHostMock, ShellHarness } from './harness';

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
    if (path !== '/' && path !== '/remoteEntry.js' && !/^\/assets\/[\w.-]+$/.test(path)) return void res.writeHead(404).end();
    const file = path === '/' ? '/printer.html' : path;
    res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
    res.end(readFileSync(join(process.env.PRODUCTION_SHELL_DIR!, file)));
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
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png` });
}

async function openWindow(page: Page, scheme: string, control: object | null, found: object[]): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.addInitScript(installHostMock);
  await page.addInitScript(([theme, control, found]) => Object.assign((window as any).__host.commands, {
    printer_window_state: () => ({ theme, control }),
    printer_window_find: () => found,
    printer_window_add: ({ access_code }: any) => ({ problem: access_code ? '' : 'access_code' }),
    printer_window_allow: ({ storage }: any) => ({ problem: storage.includes('nonsense') ? 'storage' : '' }),
    printer_window_close: () => null,
  }), [scheme, control, found] as const);
  await page.setViewportSize({ width: 480, height: 600 });
  await page.goto(origin);
  await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
  return problems;
}
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as any).__host.calls.filter((x: any) => x.cmd === c).map((x: any) => x.args), cmd);

const PRINTERS = [
  { id: 'p1', name: 'Workshop', shared: true, allow_control: false, state: 'connected', fort: 'default', fort_name: 'Home' },
  { id: 'p2', name: 'Office', shared: false, allow_control: false, state: 'off' },
  { id: 'p3', name: 'The printer with a very long name in the back of the garage', shared: true, allow_control: true, state: 'printer_access_code', fort: 'default', fort_name: 'Home' },
];

/** Plays the app. */
function mockPrinters(printers: any[]): void {
  const w = window as any;
  w.__WORKFORT_HOST__.capabilities.push('printers_status');
  const change = (id: string, over: object) => {
    printers = printers.map((p) => (p.id === id ? { ...p, ...over } : p));
    return { printers };
  };
  Object.assign(w.__host.commands, {
    printers_status: () => ({ printers }),
    printers_add: () => ({ printers }),
    printers_share: ({ id, enabled }: any) =>
      change(id, { shared: enabled, allow_control: false, state: enabled ? 'connected' : 'off', fort: 'default', fort_name: 'Home' }),
    printers_control: ({ id, enabled }: any) => (enabled ? { printers } : change(id, { allow_control: false })),
    printers_remove: ({ id }: any) => ({ printers: (printers = printers.filter((p) => p.id !== id)) }),
    // What the app's window leads to.
    allowed: ({ id }: any) => w.__host.emit('workfort://printers-status', change(id, { allow_control: true })),
  });
}

async function openSettings(page: Page, scheme: string, printers: object[]): Promise<void> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  await page.addInitScript(mockPrinters, printers);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByText('Settings…').click();
  await page.locator('[data-add-printer]').scrollIntoViewIfNeeded();
}

test.describe('settings', () => {
  test.use({ viewport: { width: 1000, height: 800 } });
  for (const scheme of ['dark', 'light'] as const) {
    test(`shares a printer, and leaves control to the app's window (${scheme})`, async ({ page }) => {
      await openSettings(page, scheme, PRINTERS);
      await shot(page, `printers-1-settings-${scheme}`);
      const control = page.getByRole('switch', { name: 'Allow control of Workshop' });
      await expect(control).not.toBeChecked();
      await control.click();
      await expect.poll(() => calls(page, 'printers_control')).toEqual([{ id: 'p1', enabled: true }]);
      await expect(control).not.toBeChecked();
      await page.evaluate(() => (window as any).__host.commands.allowed({ id: 'p1' }));
      await expect(control).toBeChecked();
      await control.click();
      await expect(control).not.toBeChecked();

      await expect(page.getByRole('switch', { name: 'Allow control of Office' })).toHaveCount(0);
      await page.getByRole('switch', { name: 'Share Office' }).click();
      await expect(page.getByRole('switch', { name: 'Allow control of Office' })).not.toBeChecked();

      await page.getByRole('button', { name: 'More actions for Workshop' }).click();
      await shot(page, `printers-2-menu-${scheme}`);
      await page.getByRole('menuitem', { name: 'Disconnect' }).click();
      await expect(page.locator('[data-printer=p1] [data-printer-state]')).toHaveText('Not shared');

      await page.getByRole('button', { name: 'More actions for Workshop' }).click();
      await page.getByRole('menuitem', { name: 'Remove' }).click();
      await expect(page.getByText('Remove Workshop?')).toBeVisible();
      await shot(page, `printers-3-remove-${scheme}`);
      await page.locator('[data-action=confirm-remove]').click();
      await expect(page.locator('[data-printer=p1]')).toHaveCount(0);
    });
  }

  test('starts empty', async ({ page }) => {
    await openSettings(page, 'dark', []);
    await shot(page, 'printers-4-empty-dark');
    await page.getByRole('button', { name: 'Add printer' }).click();
    await expect.poll(() => calls(page, 'printers_add')).toHaveLength(1);
  });

  test('fits a narrow window', async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 800 });
    await openSettings(page, 'dark', PRINTERS);
    await shot(page, 'printers-5-narrow-dark');
    for (const row of await page.locator('[data-printer]').all()) {
      expect(await row.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
    }
  });
});

for (const scheme of ['dark', 'light'] as const) {
  test(`adds a printer in the app's window (${scheme})`, async ({ page }) => {
    const problems = await openWindow(page, scheme, null, [{ host: '192.0.2.7', name: 'Workshop', model: 'Centauri Carbon 2' }]);
    await expect(page).toHaveTitle('3D Printers - WorkFort');
    await page.getByRole('radio', { name: /Workshop/ }).click();
    await expect(page.getByRole('textbox', { name: 'Printer address' })).toHaveValue('192.0.2.7');
    await page.getByRole('button', { name: 'Add printer' }).click();
    await expect(page.getByText('Enter the access code.')).toBeVisible();
    await expect(page.getByLabel('Access code')).toBeFocused();
    await shot(page, `printers-6-add-${scheme}`);
    await page.getByLabel('Access code').fill('Ab3dEfGh');
    await page.getByLabel('Access code').press('Enter');
    await expect.poll(() => calls(page, 'printer_window_add')).toEqual([
      { host: '192.0.2.7', name: 'Workshop', access_code: '' }, { host: '192.0.2.7', name: 'Workshop', access_code: 'Ab3dEfGh' },
    ]);
    expect(problems).toEqual([]);
  });

  test(`allows control in the app's window (${scheme})`, async ({ page }) => {
    const problems = await openWindow(page, scheme, { name: 'Workshop', fort_name: 'Home', storage: [] }, []);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Allow control of Workshop?');
    await shot(page, `printers-7-allow-${scheme}`);
    await page.getByRole('textbox').fill('nonsense');
    await page.getByRole('button', { name: 'Allow control' }).click();
    await expect(page.getByText('Enter a valid address.')).toBeVisible();
    await page.getByRole('textbox').fill('10.0.0.5:9000');
    await page.getByRole('button', { name: 'Allow control' }).click();
    await expect.poll(() => calls(page, 'printer_window_allow')).toEqual([{ storage: ['nonsense'] }, { storage: ['10.0.0.5:9000'] }]);
    expect(problems).toEqual([]);
  });
}
