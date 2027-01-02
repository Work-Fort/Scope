// SPDX-License-Identifier: Apache-2.0
/**
 * 3D printers in the desktop app: their part of Settings > Sharing with the app's commands
 * mocked, and the app's own window as it is served: the shell's production build under the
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

/** As `printerHeights` in `go/scope/cmd/scope-desktop/printers.go`. */
const HEIGHT: Record<string, number> = { add: 680, edit: 520, code: 340, reconnect: 400 };
const CC2 = { model: 'Elegoo Centauri Carbon 2', driver: 'elegoo_cc2' };
const WORKSHOP = { name: 'Workshop', ...CC2, fort_name: 'Home', allow_control: false, storage: [] };

/** `answers` are what the app says to a code, one after the other; after them it never answers. */
async function openWindow(page: Page, scheme: string, state: object, { found = [] as object[], answers = [] as string[] } = {}): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.addInitScript(installHostMock);
  await page.addInitScript(([state, found, answers]) => {
    const w = window as any;
    const answer = () => (answers.length ? { problem: answers.shift() } : new Promise(() => {}));
    Object.assign(w.__host.commands, {
      printer_window_state: () => state,
      printer_window_find: () => (w.__searching ? new Promise(() => {}) : found),
      printer_window_add: ({ access_code }: any) => ({ problem: access_code ? '' : 'access_code' }),
      printer_window_edit: ({ storage }: any) => ({ problem: storage.includes('nonsense') ? 'storage' : '' }),
      printer_window_code: answer,
      printer_window_reconnect: answer,
      printer_window_save_code: () => ({ problem: '' }),
      printer_window_close: () => null,
    });
  }, [{ theme: scheme, ...state }, found, answers] as const);
  if (page.viewportSize()!.width > 480) await page.setViewportSize({ width: 480, height: HEIGHT[(state as { task: string }).task]! });
  await page.goto(origin);
  await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
  return problems;
}
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as any).__host.calls.filter((x: any) => x.cmd === c).map((x: any) => x.args), cmd);

const printer = (id: string, name: string, state: string, over: object = {}) => ({
  id, name, model: 'Elegoo Centauri Carbon 2', shared: state !== 'off', allow_control: false, state,
  ...(state === 'off' ? {} : { fort: 'home', fort_name: 'Home' }), ...over,
});
/** Every state once. */
const PRINTERS = [
  printer('p1', 'Attic', 'connected'), printer('p2', 'Basement', 'connected', { allow_control: true }), printer('p3', 'Classroom 1', 'connecting'),
  printer('p4', 'Classroom 2', 'printer_offline'), printer('p5', 'Classroom 10', 'printer_access_code'),
  printer('p6', 'Garage', 'printer_changed', { allow_control: true }), printer('p7', 'Lab', 'printer_busy'), printer('p8', 'Library', 'fort_offline'),
  printer('p9', 'Loft', 'signed_out'), printer('p10', 'Office', 'off'), printer('p11', 'Reception', 'no_service'), printer('p12', 'Shed', 'not_allowed'),
  printer('p13', 'Studio', 'replaced'), printer('p14', 'The printer with a very long name in the back of the second workshop', 'connected'),
  printer('p15', 'Yard', 'developer_mode_off', { allow_control: true, model: 'Bambu Lab A1' }),
];

/** Plays the app. */
function mockPrinters(printers: any[]): void {
  const w = window as any;
  w.__WORKFORT_HOST__.capabilities.push('printers_status', 'printers_credentials');
  const change = (id: string, over: object) => {
    printers = printers.map((p) => (p.id === id ? { ...p, ...over } : p));
    return { printers };
  };
  const same = () => ({ printers });
  Object.assign(w.__host.commands, {
    get_device_bridge_status: () => ({
      enabled: true, phones_enabled: true, serial_enabled: true, browsers_enabled: true, connection: 'connected', error: null, local_listen: null, devices: [],
    }),
    printers_status: same, printers_add: same, printers_edit: same, printers_code: same, printers_credentials: same, printers_reconnect: same,
    printers_share: ({ id, enabled }: any) =>
      change(id, { shared: enabled, allow_control: false, state: enabled ? 'connected' : 'off', fort: 'home', fort_name: 'Home' }),
    printers_remove: ({ id }: any) => ({ printers: (printers = printers.filter((p) => p.id !== id)) }),
    // What the app's window leads to.
    changed: ({ id, ...over }: any) => w.__host.emit('workfort://printers-status', change(id, over)),
  });
}

const dialog = (page: Page) => page.locator('void-dialog.settings');
const row = (page: Page, id: string) => dialog(page).locator(`[data-printer="${id}"]`);
async function openPrinters(page: Page, scheme: string, printers: object[]): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  await page.addInitScript(mockPrinters, printers);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await dialog(page).locator('void-tabs-trigger[value="sharing"]').click();
  await dialog(page).locator('[data-sharing-kind="printer"]').click();
}

test.describe('in a wide window', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  for (const scheme of ['dark', 'light'] as const) {
    test(`lists every printer with its state and what the Fort can do (${scheme})`, async ({ page }) => {
      await openPrinters(page, scheme, PRINTERS);
      await expect(dialog(page).locator('[data-sharing-kind="printer"]')).toHaveText(/3D printers\s*15/);
      await expect(dialog(page).getByRole('searchbox', { name: 'Search 15 printers' })).toBeVisible();
      await shot(page, `printers-list-${scheme}`);
      // A long line ends with "…", and no cell runs into the next.
      for (const r of await dialog(page).locator('[data-printer]').all()) {
        const boxes = await r.locator('[role=cell]').evaluateAll((cells) => cells.map((c) => [c.getBoundingClientRect().right, c.scrollWidth - c.clientWidth, c.getBoundingClientRect().left]));
        for (const [i, [, over, left]] of boxes.entries()) {
          expect(over).toBeLessThanOrEqual(0);
          if (i) expect(left).toBeGreaterThanOrEqual(boxes[i - 1]![0]!);
        }
      }
      await row(page, 'p15').scrollIntoViewIfNeeded();
      await expect(row(page, 'p15').locator('[data-printer-state]')).toHaveText('Developer Mode is off · Bambu Lab A1');
      await shot(page, `printers-list-end-${scheme}`);
    });
  }

  test('shares a printer, and leaves what the Fort can do to the window of the app', async ({ page }) => {
    await openPrinters(page, 'dark', PRINTERS);
    await expect(row(page, 'p10')).toHaveText(/^Office\s*Not shared · Elegoo Centauri Carbon 2\s*Update access code\s*Remove$/);
    await row(page, 'p10').getByRole('switch', { name: 'Share Office with the Fort' }).click();
    await expect(row(page, 'p10').locator('[data-printer-can]')).toHaveText('Watch only');
    await row(page, 'p10').getByRole('button', { name: 'Edit what the Fort can do with Office' }).click();
    await expect.poll(() => calls(page, 'printers_edit')).toEqual([{ id: 'p10' }]);
    await expect(row(page, 'p10').locator('[data-printer-can]')).toHaveText('Watch only');
    await page.evaluate(() => (window as any).__host.commands.changed({ id: 'p10', allow_control: true }));
    await expect(row(page, 'p10').locator('[data-printer-can]')).toHaveText('Print and stop');

    await row(page, 'p5').getByRole('button', { name: 'Update code: Classroom 10' }).click();
    await expect.poll(() => calls(page, 'printers_code')).toEqual([{ id: 'p5' }]);
    await row(page, 'p6').getByRole('button', { name: 'Connect again: Garage' }).click();
    await expect.poll(() => calls(page, 'printers_reconnect')).toEqual([{ id: 'p6' }]);
    await dialog(page).getByRole('button', { name: 'Add printer' }).click();
    await expect.poll(() => calls(page, 'printers_add')).toHaveLength(1);

    await row(page, 'p1').getByRole('button', { name: 'More actions for Attic' }).click();
    await expect(page.getByRole('menuitem', { name: 'Update access code' })).toBeVisible();
    await shot(page, 'printers-menu-dark');
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    await expect(page.getByText('Its address and access code are deleted from this computer. You can add it again later.')).toBeVisible();
    await shot(page, 'printers-remove-dark');
    await page.locator('[data-action=confirm-remove-printer]').click();
    await expect(row(page, 'p1')).toHaveCount(0);

    await dialog(page).getByRole('searchbox').fill('class');
    await expect(dialog(page).locator('[data-printer]')).toHaveCount(3);
  });

  test("keeps another Fort's name readable in a long line", async ({ page }) => {
    const other = { fort: 'work', fort_name: 'Work on the second floor' };
    await openPrinters(page, 'dark', [
      printer('p1', 'Attic', 'connected', other), printer('p2', 'Basement', 'printer_busy', other),
      printer('p3', 'Cellar', 'connected', { fort: 'work', fort_name: 'The Fort with a very long name that nobody could ever read in one line of this list' }),
    ]);
    const line = (id: string) => row(page, id).locator('[data-printer-state]').evaluate((state) => {
      const cut = (e: Element) => e.scrollWidth > e.clientWidth;
      const [model, fort] = [...state.children];
      return { model: cut(model!), fort: cut(fort!), runsOut: fort!.getBoundingClientRect().right > state.parentElement!.getBoundingClientRect().right + 0.5 };
    });
    await shot(page, 'printers-other-fort-dark');
    expect(await line('p1')).toEqual({ model: true, fort: false, runsOut: false });
    expect(await line('p2')).toEqual({ model: true, fort: false, runsOut: false });
    expect(await line('p3')).toEqual({ model: true, fort: true, runsOut: false });
  });

  test("opens the app's window for an access code when the Fort's page asks", async ({ page }) => {
    await openPrinters(page, 'dark', [printer('p1', 'Attic', 'printer_access_code', { bridged: true }), printer('p2', 'Basement', 'replaced')]);
    const ask = (printerId: string) => page.evaluate((id) => {
      const event = new CustomEvent('workfort:open-printer-credentials', { detail: { printerId: id }, cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }, printerId);
    expect([await ask('p1'), await ask('p2')]).toEqual([true, false]);
    await expect.poll(() => calls(page, 'printers_credentials')).toEqual([{ id: 'p1' }]);
  });

  test('starts empty', async ({ page }) => {
    await openPrinters(page, 'dark', []);
    await expect(dialog(page).locator('[data-device-none]')).toHaveText('No printers. Choose Add printer to add one.');
    await shot(page, 'printers-empty-dark');
  });
});

test.describe('as wide as a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('has a page for the printers and one for each', async ({ page }) => {
    await openPrinters(page, 'dark', PRINTERS);
    await expect(row(page, 'p2')).toHaveText(/^Basement\s*Ready$/);
    await shot(page, 'printers-narrow-list-dark');
    for (const r of await dialog(page).locator('[data-printer]').all()) expect(await r.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
    await row(page, 'p6').getByRole('button', { name: 'Garage' }).click();
    await expect(dialog(page).locator('[data-printer-fix]')).toBeVisible();
    await shot(page, 'printers-narrow-printer-dark');
    await dialog(page).getByRole('button', { name: 'What the Fort can do' }).click();
    await expect.poll(() => calls(page, 'printers_edit')).toEqual([{ id: 'p6' }]);
    await dialog(page).getByRole('button', { name: 'More actions for Garage' }).click();
    await shot(page, 'printers-narrow-menu-dark');
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    await shot(page, 'printers-narrow-remove-dark');
    await page.locator('[data-action=confirm-remove-printer]').click();
    await expect(dialog(page).locator('[data-printer-list]')).toBeVisible();
    await dialog(page).locator('[data-action=back]').click();
    await expect(dialog(page).locator('[data-sharing-kind="printer"]')).toHaveText(/3D printers\s*Ready\s*14/);
  });
});

const bambu = (model: string) => ({ model: `Bambu Lab ${model}`, driver: 'bambu_lan' });
const FOUND = [
  { host: '192.0.2.12', name: 'Office', ...bambu('P1S') }, { host: '192.0.2.15', name: 'Classroom 1', ...bambu('A1') }, { host: '192.0.2.7', name: 'Workshop', ...CC2 },
];
for (const [size, viewport] of [['', { width: 1440, height: 900 }], ['-narrow', { width: 390, height: 844 }]] as const) {
  test.describe(`the window of the app${size}`, () => {
    test.use({ viewport });

    test('adds a printer', async ({ page }) => {
      const problems = await openWindow(page, 'dark', { task: 'add', printer: null }, { found: FOUND });
      await expect(page).toHaveTitle('3D Printers - WorkFort');
      await expect(page.getByRole('radio')).toHaveCount(3);
      await page.getByRole('radio', { name: 'Bambu Lab P1S' }).click();
      await expect(page.getByText('On the printer, open Settings, then WLAN. The code is under LAN Only Mode.')).toBeVisible();
      await shot(page, `printers-add-found-bambu${size}-dark`);
      await page.getByRole('radio', { name: 'Elegoo Centauri Carbon 2' }).click();
      await expect(page.getByRole('textbox', { name: 'Printer address' })).toHaveValue('192.0.2.7');
      await shot(page, `printers-add-found${size}-dark`);
      await page.getByRole('button', { name: 'Add printer' }).click();
      await expect(page.getByText('Enter the access code.')).toBeVisible();
      const code = page.getByRole('textbox', { name: 'Access code' });
      await expect(code).toBeFocused();
      await code.fill('Ab3dEfGh');
      await code.press('Enter');
      await expect.poll(() => calls(page, 'printer_window_add')).toEqual([
        { host: '192.0.2.7', name: 'Workshop', access_code: '' }, { host: '192.0.2.7', name: 'Workshop', access_code: 'Ab3dEfGh' },
      ]);
      expect(problems).toEqual([]);
    });

    test('says when it searches, and when it finds nothing', async ({ page }) => {
      await openWindow(page, 'dark', { task: 'add', printer: null });
      await expect(page.getByText('No printer found. Turn it on, or enter its address.')).toBeVisible();
      await shot(page, `printers-add-none${size}-dark`);
      await page.evaluate(() => { (window as any).__searching = true; });
      await page.getByRole('button', { name: 'Search again' }).click();
      await expect(page.getByRole('button', { name: 'Searching…' })).toBeVisible();
      await shot(page, `printers-add-searching${size}-dark`);
    });

    test('chooses what the Fort can do', async ({ page }) => {
      const problems = await openWindow(page, 'dark', { task: 'edit', printer: WORKSHOP });
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('What the Fort can do with Workshop');
      await expect(page.getByRole('radio', { name: 'Watch only' })).toBeChecked();
      await expect(page.getByRole('textbox')).toHaveCount(0);
      await page.getByRole('radio', { name: 'Print and stop' }).click();
      await shot(page, `printers-edit${size}-dark`);
      await page.getByRole('textbox').fill('nonsense');
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByText('Enter a valid address.')).toBeVisible();
      await page.getByRole('textbox').fill('10.0.0.5:9000');
      await page.getByRole('button', { name: 'Save' }).click();
      await expect.poll(() => calls(page, 'printer_window_edit')).toEqual([
        { allow_control: true, storage: ['nonsense'] }, { allow_control: true, storage: ['10.0.0.5:9000'] },
      ]);
      expect(problems).toEqual([]);
    });

    test('says that a Bambu Lab printer needs Developer Mode to print', async ({ page }) => {
      const problems = await openWindow(page, 'dark', { task: 'edit', printer: { ...WORKSHOP, name: 'Office', ...bambu('P1S') } });
      const note = page.getByText('This Bambu Lab printer needs Developer Mode for that. Turn it on at the printer. It then no longer connects to Bambu Cloud.');
      await expect(page.getByRole('radio', { name: 'Watch only' })).toBeChecked();
      await expect(note).toHaveCount(0);
      await page.getByRole('radio', { name: 'Print and stop' }).click();
      await expect(note).toBeVisible();
      await shot(page, `printers-edit-bambu${size}-dark`);
      expect(problems).toEqual([]);
    });

    for (const [task, command, action] of [['code', 'printer_window_code', 'Update'], ['reconnect', 'printer_window_reconnect', 'Connect again']] as const) {
      test(`tries an access code (${task})`, async ({ page }) => {
        const problems = await openWindow(page, 'dark', { task, printer: WORKSHOP }, { answers: ['refused', 'unreachable'] });
        const code = page.getByRole('textbox');
        await expect(code).toBeFocused();
        await shot(page, `printers-${task}${size}-dark`);
        await code.fill('K7M2QX9P');
        await page.getByRole('button', { name: action, exact: true }).click();
        await expect(page.getByText('The printer did not accept this code. Check it on the printer, then try again.')).toBeVisible();
        await shot(page, `printers-${task}-refused${size}-dark`);
        await page.getByRole('button', { name: action, exact: true }).click();
        await expect(page.getByText(/^Printer not reachable\./)).toBeVisible();
        await expect(page.getByRole('button', { name: 'Save anyway' })).toHaveCount(task === 'code' ? 1 : 0);
        await shot(page, `printers-${task}-unreachable${size}-dark`);
        await page.getByRole('button', { name: 'Try again' }).click();
        await expect(page.getByRole('button', { name: 'Connecting…' })).toBeDisabled();
        await shot(page, `printers-${task}-connecting${size}-dark`);
        expect(await calls(page, command)).toEqual(Array(3).fill({ access_code: 'K7M2QX9P' }));
        expect(problems).toEqual([]);
      });
    }
  });
}
