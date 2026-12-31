// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window to set up a browser for agents, as the app serves it: the
 * shell's production build under the approval windows' policy. The app is a stand-in.
 *
 * Set `SCREENSHOT_DIR` to also save the window in both colour schemes.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { installHostMock } from './harness';

const POLICY = /const approvalCSP = ([^\n]*\n[^\n]*\n[^\n]*)/
  .exec(readFileSync(join(import.meta.dirname, '../../../go/scope/internal/loopback/loopback.go'), 'utf8'))![1]
  .replace(/"\s*\+\s*"|"/g, '').trim();
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

let server: Server;
let origin: string;
test.beforeAll(async () => {
  expect(POLICY.split('; ')).toEqual(expect.arrayContaining(["default-src 'none'", "script-src 'self'", "form-action 'none'"]));
  server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    res.setHeader('Content-Security-Policy', POLICY);
    if (path !== '/' && path !== '/remoteEntry.js' && !/^\/assets\/[\w.-]+$/.test(path)) return void res.writeHead(404).end();
    const file = path === '/' ? '/new-browser.html' : path;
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

async function open(page: Page, scheme = 'dark'): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.addInitScript(installHostMock);
  await page.addInitScript((theme) => Object.assign((window as any).__host.commands, { new_browser_theme: () => theme }), scheme);
  await page.setViewportSize({ width: 560, height: 620 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New browser for agents');
  return problems;
}

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SCREENSHOT_DIR) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png` });
}

const field = (page: Page) => page.getByRole('textbox', { name: 'Add a website' });
const created = (page: Page) =>
  page.evaluate(() => (window as any).__host.calls.filter((c: any) => c.cmd === 'new_browser_create').map((c: any) => c.args));

for (const scheme of ['dark', 'light'] as const) {
  test(`sets up a browser for some websites (${scheme})`, async ({ page }) => {
    const problems = await open(page, scheme);
    await expect(page).toHaveTitle('New Browser - WorkFort');
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    const create = page.getByRole('button', { name: 'Create browser' });
    await expect(create).toBeDisabled();
    await field(page).fill('shop.example');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await field(page).fill('https://pay.example/checkout');
    await field(page).press('Enter');
    await expect(page.locator('[data-website]')).toHaveText(['shop.example×', 'pay.example×']);
    await expect(field(page)).toHaveValue('');
    // All of it fits the window as it opens.
    expect(await page.locator('.new-browser__body').evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(0);
    await page.locator('h1').click();
    await shot(page, `new-browser-1-${scheme}`);

    await field(page).fill('file:///etc/passwd');
    await field(page).press('Enter');
    await expect(page.getByText('Use an http:// or https:// URL')).toBeVisible();
    await shot(page, `new-browser-2-refused-${scheme}`);
    await field(page).fill('');
    await page.locator('[data-website="https://shop.example"]').getByRole('button').click();
    await expect(page.locator('[data-website]')).toHaveText(['pay.example×']);
    await create.click();
    expect(await created(page)).toEqual([
      { any_website: false, websites: ['https://pay.example'], allow_downloads: false, place_orders: false, term: 'session' },
    ]);
    expect(problems).toEqual([]);
  });

  test(`sets up a browser for any website, until a date (${scheme})`, async ({ page }) => {
    const problems = await open(page, scheme);
    // The arrow keys of the field don't change the choice around it.
    await field(page).press('ArrowDown');
    await expect(page.getByRole('radio', { name: 'Only these websites' })).toBeChecked();
    await page.getByRole('radio', { name: 'Any website' }).click();
    await expect(field(page)).toBeHidden();
    await page.getByRole('checkbox', { name: 'Allow downloads' }).click();
    await page.getByRole('checkbox', { name: 'Place orders without asking' }).click();
    await page.getByRole('combobox', { name: 'How long can agents use it?' }).selectOption({ label: 'Until a date' });
    const create = page.getByRole('button', { name: 'Create browser' });
    await expect(create).toBeDisabled();
    await page.locator('[data-until] input').fill('2099-01-31T18:30');
    await expect(create).toBeEnabled();
    await shot(page, `new-browser-3-any-until-${scheme}`);
    await create.click();
    expect(await created(page)).toEqual([
      { any_website: true, websites: [], allow_downloads: true, place_orders: true, term: 'until', until: '2099-01-31T18:30' },
    ]);
    expect(problems).toEqual([]);
  });
}
