// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window that asks about a step to another website, as the app serves it: the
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
/** The most that the app gives the window. */
const MAX_HEIGHT = Number(/browserRequestMaxHeight = (\d+)/
  .exec(readFileSync(join(import.meta.dirname, '../../../go/scope/cmd/scope-desktop/browserrequest.go'), 'utf8'))![1]);
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

// Headless Chromium hides scrollbars.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

let server: Server;
let origin: string;
test.beforeAll(async () => {
  expect(POLICY.split('; ')).toEqual(expect.arrayContaining(["default-src 'none'", "script-src 'self'", "form-action 'none'"]));
  server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    res.setHeader('Content-Security-Policy', POLICY);
    if (path !== '/' && path !== '/remoteEntry.js' && !/^\/assets\/[\w.-]+$/.test(path)) return void res.writeHead(404).end();
    const file = path === '/' ? '/browser-request.html' : path;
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

const SHARED = {
  id: 'tab_1/b1', shared: true, agent: 'sales-helper', current: '',
  origin: 'https://pay.example', url: 'https://pay.example/checkout?order=1042',
};
const ISOLATED = { ...SHARED, id: 'bgr_1/b1', shared: false, agent: '', current: 'https://shop.example' };

/** Opens the window, which gets the height that the page asks for, as in the app. */
async function open(page: Page, question: object, scheme = 'dark'): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.exposeFunction('fitWindow', (height: number) => page.setViewportSize({ width: 560, height: Math.min(height, MAX_HEIGHT) }));
  await page.addInitScript(installHostMock);
  await page.addInitScript(({ theme, first }) => {
    const w = window as any;
    w.question = first;
    // Playwright makes the screen as small as the page.
    Object.defineProperty(screen, 'availHeight', { get: () => 1000 });
    Object.assign(w.__host.commands, {
      browser_request_theme: () => theme, browser_request_get: () => w.question,
      browser_request_fit: ({ height }: { height: number }) => w.fitWindow(height),
      browser_request_deny: () => null, browser_request_allow: () => null, browser_request_allow_any: () => null,
    });
  }, { theme: scheme, first: question });
  await page.setViewportSize({ width: 560, height: 430 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Open another website?');
  return problems;
}

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SCREENSHOT_DIR) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png` });
}

const answers = (page: Page) => page.evaluate(() => (window as any).__host.calls
  .filter((c: any) => /_(deny|allow|allow_any)$/.test(c.cmd)).map((c: any) => [c.cmd, c.args]));

/** All of it shows without scrolling, and without room to spare. */
async function fits(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const body = document.querySelector('.browser-request__body')!;
    const content = document.querySelector<HTMLElement>('.browser-request__content')!;
    return Math.abs(body.clientHeight - content.offsetHeight);
  })).toBeLessThanOrEqual(1);
}

for (const scheme of ['dark', 'light'] as const) {
  test(`asks about a shared tab (${scheme})`, async ({ page }) => {
    const problems = await open(page, SHARED, scheme);
    await expect(page).toHaveTitle('Browser Request - WorkFort');
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await fits(page);
    await expect(page.locator('.browser-request__lead')).toHaveText('The tab you share with sales-helper wants to go to:');
    // Every character of the address shows as it is.
    await expect(page.locator('.browser-request__url')).toHaveCSS('font-variant-ligatures', 'none');
    expect(await page.locator('.browser-request__lead').evaluate((e) => getComputedStyle(e).fontSize)).toBe('16px');
    for (const b of await page.locator('.browser-request__footer void-button').all()) expect((await b.boundingBox())!.height).toBe(40);
    await shot(page, `browser-request-1-question-${scheme}`);

    const more = page.getByRole('button', { name: 'More options' });
    await more.click();
    const item = page.getByRole('menuitem');
    await expect(item).toHaveText('Allow any website');
    const [menuBox, moreBox] = [await item.boundingBox(), await more.boundingBox()];
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(moreBox!.y);
    expect(menuBox!.y).toBeGreaterThanOrEqual(0);
    await shot(page, `browser-request-2-menu-${scheme}`);

    await item.click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Allow any website?');
    await expect(page.getByText('This is your own Chrome.')).toBeVisible();
    await fits(page);
    await shot(page, `browser-request-3-warning-${scheme}`);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Open another website?');
    await fits(page);
    expect(await answers(page)).toEqual([]);
    await more.click();
    await item.click();
    await page.getByRole('button', { name: 'Allow any website' }).click();
    expect(await answers(page)).toEqual([['browser_request_allow_any', { id: 'tab_1/b1' }]]);
    expect(problems).toEqual([]);
  });

  test(`asks about a browser for agents (${scheme})`, async ({ page }) => {
    const problems = await open(page, ISOLATED, scheme);
    await expect(page.locator('.browser-request__lead')).toHaveText('The browser for agents is on shop.example. It wants to go to:');
    await fits(page);
    await shot(page, `browser-request-4-separate-${scheme}`);
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem').click();
    await expect(page.getByText("Agents can open every website in this browser. You won't be asked again.")).toBeVisible();
    await expect(page.getByText('your own Chrome')).toHaveCount(0);
    await fits(page);
    await shot(page, `browser-request-5-separate-warning-${scheme}`);
    expect(problems).toEqual([]);
  });
}

test('wraps a long address, and cuts nothing off', async ({ page }) => {
  await open(page, { ...SHARED, origin: `https://${'long-name.'.repeat(12)}example`, url: `https://${'long-name.'.repeat(12)}example/${'a1b2'.repeat(80)}` });
  await fits(page);
  for (const part of ['.browser-request__website', '.browser-request__url', '.browser-request__body']) {
    expect(await page.locator(part).evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
  }
  await shot(page, 'browser-request-6-long');
  await page.getByRole('button', { name: "Don't allow" }).click();
  expect(await answers(page)).toEqual([['browser_request_deny', { id: 'tab_1/b1' }]]);
});

test('shows a fairly long address without a scrollbar', async ({ page }) => {
  await open(page, { ...SHARED, url: `https://pay.example/checkout?state=${'a1b2c3d4e5'.repeat(30)}` });
  await fits(page);
  const address = page.locator('.browser-request__url');
  expect(await address.evaluate((e) => [e.scrollHeight - e.clientHeight, (e as HTMLElement).offsetWidth - e.clientWidth])).toEqual([0, 0]);
});

test('scrolls a very long address inside its card', async ({ page }) => {
  const url = `https://pay.example/checkout?state=${'a1b2c3d4e5'.repeat(300)}`;
  await open(page, { ...SHARED, url });
  await fits(page);
  const address = page.locator('.browser-request__url');
  await expect(address).toHaveText(url);
  expect(await address.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeGreaterThan(0);
  expect(page.viewportSize()!.height).toBeLessThanOrEqual(MAX_HEIGHT);
  const footer = page.locator('.browser-request__footer');
  for (const part of [
    page.getByRole('heading', { level: 1 }), page.locator('.browser-request__website'), page.locator('.browser-request__note'),
    footer.getByRole('button', { name: 'More options' }), footer.getByRole('button', { name: "Don't allow" }),
    footer.getByRole('button', { name: 'Allow this website' }),
  ]) await expect(part).toBeInViewport({ ratio: 1 });
  await shot(page, 'browser-request-very-long-dark');

  // The keyboard gets to the end of it too.
  await address.focus();
  await page.keyboard.press('End');
  await expect.poll(() => address.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop)).toBeLessThanOrEqual(1);

  // The next address shows from its start.
  await page.evaluate(() => {
    const w = window as any;
    w.question = { ...w.question, id: 'tab_1/b2', url: `${w.question.url}/next` };
    window.dispatchEvent(new CustomEvent('workfort:browser-request'));
  });
  await expect(address).toHaveText(`${url}/next`);
  expect(await address.evaluate((e) => e.scrollTop)).toBe(0);
});

test('shows a newer step in place of the one before', async ({ page }) => {
  await open(page, SHARED);
  await page.evaluate(() => {
    const w = window as any;
    w.question = { ...w.question, id: 'tab_1/b2', origin: 'https://news.example', url: 'https://news.example/today' };
    window.dispatchEvent(new CustomEvent('workfort:browser-request'));
  });
  await expect(page.locator('.browser-request__website')).toHaveText('news.example');
  await page.waitForTimeout(600); // a press right after the change is for the one before
  await page.getByRole('button', { name: 'Allow this website' }).click();
  expect(await answers(page)).toEqual([['browser_request_allow', { id: 'tab_1/b2' }]]);
});
