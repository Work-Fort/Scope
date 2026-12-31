// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window where the user shares files with an agent, as the app serves it: the shell's
 * production build under the approval windows' policy. The app is a stand-in.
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
    const file = path === '/' ? '/share-files.html' : path;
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

const FOLDER = { id: 'bfolder_1', name: 'Invoices 2026', folder: true, files: 48, bytes: 31e6 };
const FILES = ['logo.png', 'price-list.pdf'].map((name, i) => ({ id: `bfile_${i}`, name, folder: false, files: 1, bytes: [84_000, 1_234_567][i] }));
const EMPTY = { tab: 'tab_1', agent: 'sales-helper', origins: ['https://shop.example'], any: false, sharing: false, items: [] as object[] };

/** Opens the window, which gets the height that the page asks for, as in the app. */
async function open(page: Page, files: object, scheme = 'dark'): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.exposeFunction('fitWindow', (height: number) => page.setViewportSize({ width: 560, height }));
  await page.addInitScript(installHostMock);
  await page.addInitScript(({ theme, first, folder, more }) => {
    const w = window as any;
    w.files = first;
    // Playwright makes the screen as small as the page.
    Object.defineProperty(screen, 'availHeight', { get: () => 1000 });
    const add = (items: object[]) => (w.files = { ...w.files, items: [...w.files.items, ...items] });
    Object.assign(w.__host.commands, {
      share_files_theme: () => theme, share_files_get: () => w.files,
      share_files_fit: ({ height }: { height: number }) => w.fitWindow(height),
      share_files_add_files: () => add(more), share_files_add_folder: () => add([folder]),
      share_files_remove: ({ item }: { item: string }) => (w.files = { ...w.files, items: w.files.items.filter((i: any) => i.id !== item) }),
      share_files_save: () => null, share_files_cancel: () => null,
    });
  }, { theme: scheme, first: files, folder: FOLDER, more: FILES });
  await page.setViewportSize({ width: 560, height: 480 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Share files with');
  return problems;
}

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SCREENSHOT_DIR) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png` });
}

const answers = (page: Page) => page.evaluate(() => (window as any).__host.calls
  .filter((c: any) => /_(save|cancel)$/.test(c.cmd)).map((c: any) => [c.cmd, c.args]));

/** All of it shows without scrolling, and without room to spare. */
async function fits(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const body = document.querySelector('.share-files__body')!;
    const content = document.querySelector<HTMLElement>('.share-files__content')!;
    return Math.abs(body.clientHeight - content.offsetHeight);
  })).toBeLessThanOrEqual(1);
}

for (const scheme of ['dark', 'light'] as const) {
  test(`shares files and folders (${scheme})`, async ({ page }) => {
    const problems = await open(page, EMPTY, scheme);
    await expect(page).toHaveTitle('Share Files - WorkFort');
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    const share = page.getByRole('button', { name: 'Share files' });
    await expect(share).toBeDisabled();
    await expect(page.getByRole('list')).toHaveCount(0);
    await fits(page);
    for (const b of await page.locator('.share-files__footer void-button').all()) expect((await b.boundingBox())!.height).toBe(40);
    await shot(page, `share-files-1-empty-${scheme}`);

    await page.getByRole('button', { name: 'Add folder' }).click();
    await page.getByRole('button', { name: 'Add files' }).click();
    await expect(page.getByRole('listitem')).toHaveCount(3);
    await expect(page.getByRole('listitem').first()).toContainText('48 files, 31 MB');
    await fits(page);
    await page.mouse.move(0, 0);
    await shot(page, `share-files-2-filled-${scheme}`);

    await page.getByRole('button', { name: 'Remove logo.png' }).click();
    await expect(page.getByRole('listitem')).toHaveCount(2);
    await fits(page);
    await page.getByText('On any website').click();
    await expect(page.getByRole('radio', { name: 'On any website' })).toBeChecked();
    await share.click();
    expect(await answers(page)).toEqual([['share_files_save', { tab: 'tab_1', any: true }]]);
    expect(problems).toEqual([]);
  });
}

test('ends a long list in the middle of a row, and cuts long names in the middle', async ({ page }) => {
  const name = `${'a-long-name-'.repeat(12)}2026.pdf`;
  const items = Array.from({ length: 9 }, (_, i) => ({ ...FILES[0], id: `bfile_${i}`, name: i ? `file-${i}.pdf` : name }));
  await open(page, { ...EMPTY, sharing: true, items, origins: ['https://shop.example', 'https://pay.example'] });
  await fits(page);
  await expect(page.getByText('Only on shop.example and pay.example')).toBeVisible();
  const list = page.getByRole('list');
  const box = (await list.boundingBox())!;
  const rows = await page.getByRole('listitem').all();
  const seventh = (await rows[6].boundingBox())!;
  expect(Math.abs(seventh.y + seventh.height / 2 - (box.y + box.height))).toBeLessThanOrEqual(2);
  await expect(page.getByRole('heading', { name: 'Files and folders 9' })).toBeVisible();
  const long = page.getByTitle(name);
  const [start, end] = await long.locator('span').all();
  expect(await start.evaluate((e) => e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow)).toBe('ellipsis');
  await expect(end).toHaveText('e-2026.pdf');
  const [nameBox, endBox] = [(await long.boundingBox())!, (await end.boundingBox())!];
  expect(endBox.x + endBox.width).toBeLessThanOrEqual(nameBox.x + nameBox.width + 1);
  // A short name is whole.
  expect(await page.getByTitle('file-1.pdf').locator('span').first().evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
  expect(await list.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
  await rows[8].scrollIntoViewIfNeeded();
  await expect(rows[8]).toBeInViewport();
  await rows[0].scrollIntoViewIfNeeded();
  await shot(page, 'share-files-3-many');
});

test('shows six rows whole, without scrolling', async ({ page }) => {
  await open(page, { ...EMPTY, items: Array.from({ length: 6 }, (_, i) => ({ ...FILES[0], id: `bfile_${i}` })) });
  await expect(page.getByRole('listitem')).toHaveCount(6);
  await fits(page);
  expect(await page.getByRole('list').evaluate((e) => e.scrollHeight - e.clientHeight)).toBe(0);
});

test('saves an empty list to stop sharing the files', async ({ page }) => {
  await open(page, { ...EMPTY, sharing: true, items: [FOLDER] });
  await page.getByRole('button', { name: 'Remove Invoices 2026' }).click();
  await expect(page.getByRole('list')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save' }).click();
  expect(await answers(page)).toEqual([['share_files_save', { tab: 'tab_1', any: false }]]);
});
