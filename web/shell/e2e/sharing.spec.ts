// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Sharing in the desktop shell, with the app's commands and the fort's Hive and
 * Nexus mocked: the phones, serial ports, browsers and tabs of this computer, who is using
 * them, and the dialog with who can use each of them.
 *
 * Set `SCREENSHOT_DIR` to also save the screens, at 1440x900 and 390x844, in both colour schemes.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

type Device = Record<string, unknown> & { local_id: string; serial: string; enabled: boolean; device_id: string | null };
type Grant = { kind: string; id: string };

const device = (kind: string, prefix: string, serial: string, label: string, over: object = {}): Device => ({
  local_id: `${prefix}:${serial}`, kind, serial, label, enabled: true, device_id: `rdev_${serial}`,
  lease: null, streaming: false, last_error: null, busy: false, ...over,
});
const off = { enabled: false, device_id: null };
/** As Nexus: it names the VM's owner, not the agent. */
const usedBy = (agent: string) => ({ lease: { lease_id: `l-${agent}`, lessee: 'hive', vm_id: `vm-${agent}`, until_revoked: true } });
const phone = (serial: string, label: string, over?: object) => device('adb', 'usb', serial, label, over);
const port = (serial: string, label: string, over?: object) => device('serial', 'serial', serial, label, over);
const tab = (serial: string, title: string, host: string, over?: object) =>
  device('browser', 'browser', serial, 'Shared tab', { session_only: true, page_title: title, page_origin: `https://${host}`, ...over });
const browser = (n: number, over?: object) =>
  device('browser', 'browser', `bgr_${n}`, `Browser ${n}`, { browser: { origins: ['https://shop.example'], allow_any_origin: false, term: 'until_revoked' }, ...over });

const BUSY = 'Another program is using this phone (for example adb on this computer). Close it to share the phone.';
const DEVICES: Device[] = [
  phone('P1', 'Fairphone 4', off), phone('P2', 'Galaxy S8', usedBy('old-phone-tester')), phone('P3', 'Galaxy Tab S9'), phone('P4', 'Moto G7', off),
  phone('P5', 'OnePlus 6', { last_error: BUSY, busy: true }), phone('P6', 'Pixel 3a'), phone('P7', 'Pixel 5'), phone('P8', 'Pixel 9', usedBy('mobile-tester')),
  phone('P9', 'Redmi Note 8'), phone('P10', 'Xperia 10'),
  port('S1', 'Arduino Uno (ttyACM0)', usedBy('board-tester')), port('S2', 'CP2102 USB to UART Bridge Controller (ttyUSB0)'), port('session:S3', 'USB Serial (ttyUSB1)', { session_only: true }),
  ...['FT232R', 'FT2232H', 'ESP32-S3', 'Pico Debug Probe', 'nRF52 DK', 'STM32 Discovery', 'Teensy 4.1'].map((name, i) => port(`S${i + 4}`, `${name} (ttyUSB${i + 2})`, i > 4 ? off : {})),
  tab('tab_1', 'Calendar', 'calendar.example'), tab('tab_2', 'Customers', 'crm.example'), tab('tab_3', 'Inbox', 'mail.example'),
  tab('tab_4', 'Orders', 'shop.example', usedBy('order-helper')), tab('tab_5', 'Prices', 'shop.example'), tab('tab_6', 'Release notes', 'docs.example'),
  tab('tab_7', 'Spring sale', 'shop.example', usedBy('sales-helper')), tab('tab_8', 'Tasks', 'board.example'), tab('tab_9', 'Invoices', 'billing.example'),
  tab('tab_10', 'Team photos', 'photos.example', off),
  ...Array.from({ length: 10 }, (_, i) => browser(i + 1, i === 9 ? usedBy('web-tester') : i > 6 ? off : {})),
];
const STATUS = {
  enabled: true, phones_enabled: true, serial_enabled: true, browsers_enabled: true, connection: 'connected', error: null, local_listen: null, devices: DEVICES,
};
type Status = typeof STATUS;

const TEAMS = ['Mobile', 'Design', 'Web', 'Release', 'Sales', 'Support', 'Docs', 'Print', 'Data', 'Shop', 'Board', 'Finance', 'Legal', 'Travel'];
const NAMED = [
  ['mobile-tester', 0], ['old-phone-tester', 0], ['web-tester', 2], ['release-helper', 3], ['sales-helper', 4], ['order-helper', 4], ['docs-helper', 1],
  ['build-helper', 3], ['photo-helper', 1], ['test-helper', 0], ['notes-helper', 1], ['board-tester', 10],
] as const;
/** 1,212 agents. */
const AGENTS = [
  ...NAMED.map(([name, team]) => ({ id: name, name, team })),
  ...Array.from({ length: 1200 }, (_, i) => ({ id: `agent-${i}`, name: i < 14 ? `helper-${TEAMS[i]!.toLowerCase()}` : `${TEAMS[i % 14]!.toLowerCase()}-agent-${i + 1}`, team: i % 14 })),
].map((a) => ({ ID: a.id, Name: a.name, TeamID: `team-${a.team}`, NexusVMID: `vm-${a.id}` }));
const DIRECTORY = {
  etag: '1',
  teams: TEAMS.map((name, i) => ({
    id: `team-${i}`, slug: name.toLowerCase(), display_name: `${name} team`,
    members: [
      ...AGENTS.filter((a) => a.TeamID === `team-${i}`).map((a) => ({ kind: 'agent', principal: a.ID, username: a.ID })),
      { kind: 'user', principal: 'kazw', username: 'kazw' },
    ],
  })),
};
const agents = (...ids: string[]): Grant[] => ids.map((id) => ({ kind: 'agent', id }));
const team = (n: number): Grant => ({ kind: 'team', id: `team-${n}` });
const TWELVE = [
  ...agents('mobile-tester'), team(1), ...agents('old-phone-tester', 'web-tester', 'release-helper'), team(0), ...agents('sales-helper', 'docs-helper', 'photo-helper'),
  team(3), ...agents('notes-helper', 'agent-gone'),
];
/** Who can use a device, by its serial, or by its ID while that is made up for one share. */
const GRANTS: Record<string, Grant[]> = {
  P7: TWELVE, P8: [...agents('mobile-tester', 'web-tester'), team(1)], P2: agents('old-phone-tester'), P3: [team(1)], S1: agents('board-tester'), S2: [team(10)],
  'rdev_session:S3': agents('board-tester'), rdev_tab_7: TWELVE.slice(0, 10), rdev_tab_4: agents('order-helper'), rdev_tab_3: [team(4)],
  bgr_10: [team(1)], bgr_1: agents('web-tester', 'sales-helper', 'docs-helper', 'build-helper'),
};

/** Plays the desktop app, and the fort's side of who can use a device. */
function mockApp([first, lists]: [Status, Record<string, Grant[]>]): void {
  const w = window as any;
  const { fetch } = window;
  let status = first;
  w.__grantCalls = [];
  w.__refuseSaves = '';
  w.__refuseReads = '';
  const update = (next: Partial<Status>) => {
    status = { ...status, ...next };
    w.__host.emit('workfort://device-bridge-status', status);
    return status;
  };
  const change = (is: (d: Device) => boolean, over: object) => update({ devices: status.devices.map((d) => (is(d) ? { ...d, ...over } : d)) });
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    const key = /^\/forts\/default\/api\/(?:hive\/v1\/me\/devices\/[^/]+\/([^/]+)\/grants|nexus\/v1\/remote-devices\/([^/]+)\/session-grants)$/.exec(path);
    if (!key) return fetch(input, init);
    const method = init?.method ?? 'GET';
    const id = decodeURIComponent((key[1] ?? key[2])!);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    w.__grantCalls.push({ method, path: path.replace('/forts/default/api', ''), ...(body ? { grants: body.grants ?? [] } : {}) });
    if (method !== 'GET' && w.__refuseSaves) return Response.json({ detail: w.__refuseSaves }, { status: 503 });
    if (method === 'GET' && w.__refuseReads) return Response.json({ detail: w.__refuseReads }, { status: 503 });
    if (method === 'PUT') lists[id] = body.grants ?? [];
    if (method === 'DELETE') {
      lists[id] = [];
      return new Response(null, { status: 204 });
    }
    return Response.json({ grants: lists[id] ?? [] });
  };
  Object.assign(w.__host.commands, {
    get_device_bridge_status: () => status,
    set_device_kind_enabled: ({ kind, enabled }: any) =>
      update({ [({ adb: 'phones_enabled', serial: 'serial_enabled', browser: 'browsers_enabled' } as any)[kind]]: enabled }),
    // Off ends the use of the device and takes it out of the fort.
    set_device_sharing_enabled: ({ localId, enabled }: any) => {
      const d = status.devices.find((x) => x.local_id === localId)!;
      return change((x) => x === d, { enabled, lease: null, device_id: enabled ? `rdev_${d.serial}` : null });
    },
    take_back_device: ({ deviceId }: any) => void change((d) => d.device_id === deviceId, { lease: null }),
    remove_browser: ({ localId }: any) => void update({ devices: status.devices.filter((d) => d.local_id !== localId) }),
    new_browser_open: () => null,
  });
  w.__WORKFORT_HOST__.capabilities.push('remove_browser', 'new_browser_open', 'lend_device_locally');
  w.__update = update;
  w.__change = (id: string, over: object) => void change((d) => d.local_id === id, over);
}

const dialog = (page: Page) => page.locator('void-dialog.settings');
const who = (page: Page) => page.locator('void-dialog.who-dialog');
const row = (page: Page, id: string) => dialog(page).locator(`[data-device="${id}"]`);
const names = (page: Page, list: string) =>
  dialog(page).locator(`[data-device-list="${list}"] [data-device]`).evaluateAll((rows) => rows.map((r) => r.getAttribute('data-device')));
const grantCalls = (page: Page): Promise<{ method: string; path: string; grants?: Grant[] }[]> => page.evaluate(() => (window as any).__grantCalls);
const pane = (page: Page) => who(page).locator('void-tabs-content[active]');
const entries = (page: Page) => pane(page).locator('[data-grantee]');
const entry = (page: Page, key: string) => pane(page).locator(`[data-grantee="${key}"]`);
const all = (page: Page) => who(page).locator('[data-access-all]');
const save = (page: Page) => who(page).locator('[data-access-save]');
const showTab = (page: Page, value: string) => who(page).locator(`void-tabs-trigger[value="${value}"]`).click();
const search = (page: Page, text: string) => pane(page).getByRole('searchbox').fill(text);
const kindLink = (page: Page, kind: string) => dialog(page).locator(`[data-sharing-kind="${kind}"]`);

async function start(page: Page, scheme: 'light' | 'dark' = 'dark', status: Partial<Status> = {}): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  const json: Record<string, unknown> = { '/hive/v1/agents': AGENTS, '/hive/v1/directory/teams': DIRECTORY };
  await page.route(
    (url) => url.pathname.startsWith('/forts/default/api/') && url.pathname.replace('/forts/default/api', '') in json,
    (route) => route.fulfill({ json: json[new URL(route.request().url()).pathname.replace('/forts/default/api', '')] }),
  );
  await page.addInitScript(mockApp, [{ ...STATUS, ...status }, GRANTS] as [Status, Record<string, Grant[]>]);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
}
async function openSharing(page: Page, scheme?: 'light' | 'dark', status?: Partial<Status>): Promise<void> {
  await start(page, scheme, status);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await dialog(page).locator('void-tabs-trigger[value="sharing"]').click();
}
const editAccess = (page: Page, id: string) => row(page, id).getByRole('button', { name: /^Edit who can use/ }).click();

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${dir}/${name}.png` });
}

test.describe('in a wide window', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('keeps one size, lists each kind with who is using and who can use it, and scrolls only the list', async ({ page }) => {
    await openSharing(page);
    const size = () => dialog(page).getByRole('dialog', { name: 'Settings' }).boundingBox();
    expect(await size()).toMatchObject({ width: 1040, height: 720 });
    await expect(dialog(page).locator('.settings-tabs > void-tabs > void-tabs-list > void-tabs-trigger').first()).toHaveText('General');
    await expect(kindLink(page, 'adb')).toHaveText(/Phones\s*10/);
    await expect(kindLink(page, 'serial')).toHaveText(/Serial ports\s*10/);
    await expect(kindLink(page, 'browser')).toHaveText(/Browsers and tabs\s*20/);
    // In use first, then by name.
    expect(await names(page, 'adb')).toEqual(['P2', 'P8', 'P1', 'P3', 'P4', 'P5', 'P6', 'P7', 'P9', 'P10'].map((p) => `usb:${p}`));
    await expect(row(page, 'usb:P8').locator('[data-device-state]')).toHaveText('In use by mobile-tester');
    await expect(row(page, 'usb:P8').locator('void-status-dot')).toHaveCount(1);
    await expect(row(page, 'usb:P8').locator('[data-device-who]')).toHaveText('mobile-tester, +2');
    await expect(row(page, 'usb:P3').locator('[data-device-who]')).toHaveText('Design team');
    await expect(row(page, 'usb:P6').locator('[data-device-who]')).toHaveText('Only you');
    await expect(row(page, 'usb:P4')).toHaveText(/^Moto G7\s*Not shared$/);
    await expect(row(page, 'usb:P4').getByRole('button')).toHaveCount(0);
    await expect(row(page, 'usb:P5')).toContainText(BUSY);
    await expect(row(page, 'usb:P5')).not.toContainText('Ready');
    // Of a device that is off the fort isn't asked, as that would name it.
    expect((await grantCalls(page)).map((c) => c.path).filter((p) => /P1\/|P4/.test(p))).toEqual([]);

    const head = dialog(page).locator('.sharing__head');
    const before = await head.boundingBox();
    await row(page, 'usb:P10').scrollIntoViewIfNeeded();
    expect(await head.boundingBox()).toEqual(before);

    await kindLink(page, 'browser').click();
    await expect(dialog(page).getByRole('searchbox', { name: 'Search 10 tabs' })).toBeVisible();
    await expect(row(page, 'browser:tab_7')).toContainText('Spring sale, shop.example');
    await dialog(page).locator('.sharing__lists void-tabs-trigger[value="browser"]').click();
    await expect(dialog(page).getByRole('button', { name: 'New browser' })).toBeVisible();
    await expect(row(page, 'browser:bgr_1').getByRole('button', { name: /More actions/ })).toBeVisible();
    for (const value of ['general', 'forts', 'notifications', 'theme', 'access', 'about']) {
      await dialog(page).locator(`.settings-tabs > void-tabs > void-tabs-list > [value="${value}"]`).click();
      expect(await size(), value).toMatchObject({ width: 1040, height: 720 });
    }
  });

  test('keeps the order while Settings is open', async ({ page }) => {
    await openSharing(page);
    const before = await names(page, 'adb');
    await page.evaluate(() => (window as any).__change('usb:P9', { lease: { lease_id: 'l9', lessee: 'hive', vm_id: 'vm-web-tester' } }));
    await expect(row(page, 'usb:P9').locator('[data-device-state]')).toHaveText('In use by web-tester');
    await row(page, 'usb:P2').getByRole('button', { name: 'Disconnect Galaxy S8' }).click();
    await expect(row(page, 'usb:P2').locator('[data-device-state]')).toHaveText('Ready');
    await expect(row(page, 'usb:P2').getByRole('button', { name: /Disconnect/ })).toHaveCount(0);
    expect(await names(page, 'adb')).toEqual(before);
    // Disconnect ends the use, and not who can use it.
    await expect(row(page, 'usb:P2').locator('[data-device-who]')).toHaveText('old-phone-tester');
    expect((await grantCalls(page)).filter((c) => c.method !== 'GET')).toEqual([]);
    await dialog(page).getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.locator('void-dropdown-menu-item[value="settings"]').click();
    await dialog(page).locator('void-tabs-trigger[value="sharing"]').click();
    expect((await names(page, 'adb')).slice(0, 3)).toEqual(['usb:P8', 'usb:P9', 'usb:P1']);
  });

  for (const scheme of ['dark', 'light'] as const) {
    test(`has red buttons to end the use of a phone, and a plain one to share it (${scheme})`, async ({ page }) => {
      const over: Record<string, object> = {
        'usb:P8': { device_id: null, lease: { lease_id: 'local-1', lessee: 'local containers', local: true, until_revoked: true } },
        'usb:P1': { enabled: true },
      };
      await openSharing(page, scheme, {
        local_listen: '127.0.0.1:5037', devices: DEVICES.map((d) => ({ ...d, ...over[d.local_id] })),
      } as object);
      const button = (id: string, label: string) => row(page, id).locator(`void-button[aria-label="${label}"]`);
      for (const stop of [button('usb:P2', 'Disconnect Galaxy S8'), button('usb:P8', 'Stop local share: Pixel 9')]) {
        await expect(stop).toBeVisible();
        await expect(stop).toHaveAttribute('variant', 'outline');
        await expect(stop).toHaveAttribute('color', 'error');
      }
      const share = button('usb:P1', 'Share locally: Fairphone 4');
      await expect(share).toBeVisible();
      await expect(share).toHaveAttribute('variant', 'outline');
      await expect(share).not.toHaveAttribute('color', 'error');
      await shot(page, `stop-buttons-1440-${scheme}`);
    });
  }

  test('adds every one of over 1,200 agents at once, and removes some', async ({ page }) => {
    await openSharing(page);
    await editAccess(page, 'usb:P7');
    expect(await who(page).getByRole('dialog').boundingBox()).toMatchObject({ width: 640, height: 640 });
    await expect(pane(page).locator('[data-access-term]')).toHaveText('They can use the phone whenever you plug it in and share it, until you remove them.');
    await expect(entry(page, 'team:team-1')).toHaveText(/Design team\s*Team, 89 agents/);
    await expect(save(page)).toHaveText('Remove');
    await showTab(page, 'agent');
    await expect(pane(page).getByRole('searchbox', { name: 'Search 1,204 agents' })).toBeVisible();
    await expect(entry(page, 'agent:mobile-tester')).toHaveCount(0);
    expect(await entries(page).count()).toBeLessThan(200);
    await all(page).click();
    await expect(save(page)).toHaveText('Add 1,204');
    await save(page).click();
    await expect(pane(page).locator('[data-access-none]')).toHaveText('No more agents to add.');
    await expect(who(page).locator('[data-access-count]')).toHaveText('1,216');
    const saved = (await grantCalls(page)).at(-1)!;
    expect(saved).toMatchObject({ method: 'PUT', path: '/hive/v1/me/devices/adb/P7/grants' });
    expect(saved.grants).toHaveLength(1216);

    // The new ones are on top. A longer list comes as the user scrolls.
    await showTab(page, 'allowed');
    await expect(entries(page).first()).toHaveAttribute('data-grantee', /^agent:/);
    await pane(page).locator('.who-dialog__list').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect.poll(() => entries(page).count()).toBeGreaterThan(100);
    await search(page, 'helper');
    await expect(all(page)).toHaveText(/Select all 22/);
    await all(page).click();
    await save(page).click();
    await expect(who(page).locator('[data-access-count]')).toHaveText('1,194');
    await who(page).getByRole('button', { name: 'Close' }).click();
    await expect(row(page, 'usb:P7').locator('[data-device-who]')).toHaveText(/, \+1,193$/);
  });

  test('keeps the ticks of each tab, also when saving fails, and says why', async ({ page }) => {
    await openSharing(page);
    await editAccess(page, 'usb:P8');
    await entry(page, 'agent:web-tester').click();
    await showTab(page, 'agent');
    await search(page, 'helper');
    await entry(page, 'agent:docs-helper').click();
    await expect(all(page)).toHaveAttribute('aria-checked', 'mixed');
    await search(page, 'board');
    await entry(page, 'agent:board-tester').click();
    await expect(save(page)).toHaveText('Add 2');
    await page.evaluate(() => { (window as any).__refuseSaves = 'the database is read-only'; });
    await save(page).click();
    await expect(who(page).locator('[data-access-error]')).toHaveText('Could not save. the database is read-only');
    await expect(save(page)).toHaveText('Add 2');
    await page.evaluate(() => { (window as any).__refuseSaves = ''; });
    await save(page).click();
    await expect(save(page)).toHaveText('Add');
    await showTab(page, 'allowed');
    await expect(save(page)).toHaveText('Remove 1');
    expect(await entries(page).evaluateAll((e) => e.map((x) => x.getAttribute('data-grantee')))).toEqual(
      expect.arrayContaining(['agent:docs-helper', 'agent:board-tester']),
    );
    await expect(entries(page).nth(2)).toHaveAttribute('data-grantee', 'agent:mobile-tester');
  });

  test('chooses for a tab in Nexus only, and never in Hive', async ({ page }) => {
    await openSharing(page);
    await kindLink(page, 'browser').click();
    await editAccess(page, 'browser:tab_1');
    await expect(pane(page)).toContainText('They can use the tab until you stop sharing it.');
    await expect(pane(page).locator('[data-access-none]')).toHaveText('None. Only you can use this tab.');
    await showTab(page, 'team');
    await entry(page, 'team:team-4').click();
    await showTab(page, 'agent');
    await search(page, 'sales-helper');
    await all(page).click();
    await save(page).click();
    await showTab(page, 'team');
    await save(page).click();
    await expect(who(page).locator('[data-access-count]')).toHaveText('2');
    await showTab(page, 'allowed');
    await all(page).click();
    await save(page).click();
    await expect(who(page).locator('[data-access-count]')).toHaveText('0');
    const path = '/nexus/v1/remote-devices/rdev_tab_1/session-grants';
    const sales = { kind: 'agent', id: 'sales-helper' };
    expect((await grantCalls(page)).filter((c) => c.method !== 'GET')).toEqual([
      { method: 'PUT', path, grants: [sales] },
      { method: 'PUT', path, grants: [{ kind: 'team', id: 'team-4' }, sales] },
      { method: 'PUT', path, grants: [] },
    ]);
    expect((await grantCalls(page)).filter((c) => /hive.*tab_/.test(c.path))).toEqual([]);
  });

  test('Edit access… in Chrome opens who can use that tab, as soon as the fort knows it', async ({ page }) => {
    await start(page);
    await page.evaluate((fresh) => {
      const w = window as any;
      w.__host.emit('workfort://open-settings', { device: 'browser:tab_new' });
      w.__addTab = (over: object) => w.__update({ devices: [...w.__devices, { ...fresh, ...over }] });
      w.__devices = w.__host.commands.get_device_bridge_status().devices;
      w.__addTab({ device_id: null });
    }, tab('tab_new', 'Spring sale', 'shop.example'));
    await expect(row(page, 'browser:tab_new')).toBeVisible();
    await expect(who(page)).toHaveCount(0);
    await page.evaluate(() => (window as any).__addTab({}));
    await expect(who(page).locator('void-dialog-title')).toHaveText('Who can use Spring sale, shop.example');
    // In front of Settings.
    await showTab(page, 'team');
    await entry(page, 'team:team-4').click();
    // The end of the share ends the dialog with it.
    await page.evaluate(() => { const w = window as any; w.__update({ devices: w.__devices }); });
    await expect(who(page)).toHaveCount(0);
  });

  test('is in front of Settings also when the tab was there before', async ({ page }) => {
    await start(page);
    for (const id of ['browser:tab_7', 'usb:P7']) {
      await page.evaluate((device) => (window as any).__host.emit('workfort://open-settings', { device }), id);
      await entries(page).first().click({ timeout: 5000 });
      await expect(save(page)).toHaveText('Remove 1');
      await who(page).getByRole('button', { name: 'Close' }).click();
      await expect(row(page, id)).toBeVisible();
    }
  });

  test('says what to do when there is nothing to share, and removes a browser', async ({ page }) => {
    await openSharing(page, 'dark', { devices: [browser(1)] });
    await expect(dialog(page).getByText('No phones. Connect one with a USB cable.')).toBeVisible();
    await kindLink(page, 'serial').click();
    await expect(dialog(page).getByText('No serial ports. Connect a device to your computer.')).toBeVisible();
    await dialog(page).getByRole('switch', { name: 'Share serial ports with the Fort' }).click();
    // Off, a kind is only its switch.
    await expect(kindLink(page, 'serial')).toHaveText('Serial ports');
    await expect(dialog(page).locator('[data-device-list]')).toHaveCount(0);
    await kindLink(page, 'browser').click();
    await expect(dialog(page).getByText('No shared tabs. Share a tab from the WorkFort Browser Co-Pilot extension in Chrome.')).toBeVisible();
    await dialog(page).locator('.sharing__lists void-tabs-trigger[value="browser"]').click();
    await row(page, 'browser:bgr_1').getByRole('button', { name: /More actions/ }).click();
    await page.locator('void-dropdown-menu-item[value="remove"]').click();
    await expect(page.locator('[data-dialog="remove-browser"]')).toContainText('This browser can open shop.example.');
    await page.locator('[data-action="confirm-remove"]').click();
    await expect(dialog(page).getByText('No browsers. Choose New browser to open one.')).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'New browser' })).toBeVisible();
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  const title = (page: Page) => dialog(page).locator('void-dialog-title');
  const back = (page: Page) => dialog(page).getByRole('button', { name: 'Back' });
  const big = async (target: Locator, least = 44) => {
    for (const one of await target.all()) {
      const box = await one.boundingBox();
      if (box) expect(Math.round(box.height), await one.evaluate((e) => e.outerHTML.slice(0, 120))).toBeGreaterThanOrEqual(least);
    }
  };

  test('goes from the kinds to a list to a device and back', async ({ page }) => {
    await openSharing(page);
    await expect(kindLink(page, 'adb')).toHaveText(/Phones\s*2 in use\s*10/);
    await big(kindLink(page, 'adb'));
    await kindLink(page, 'adb').click();
    await expect(title(page)).toHaveText('Phones');
    await expect(dialog(page).locator('void-tabs-trigger[value="general"]')).toBeHidden();
    await big(dialog(page).locator('[data-device], void-input, void-button'));
    await row(page, 'usb:P8').click();
    await expect(title(page)).toHaveText('Pixel 9');
    await expect(dialog(page).locator('[data-device-use]')).toHaveText(/In use\s*mobile-tester\s*Disconnect/);
    await dialog(page).getByRole('button', { name: 'Disconnect Pixel 9' }).click();
    await expect(dialog(page).locator('[data-device-use]')).toHaveCount(0);
    await expect(dialog(page).locator('[data-device-who]')).toHaveText(/Who can use it\s*mobile-tester, \+2/);
    await dialog(page).locator('[data-device-who]').click();
    expect(await who(page).getByRole('dialog').boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
    await big(who(page).locator('void-tabs-trigger'), 48);
    await big(who(page).locator('[data-access-pane="allowed"] [data-grantee], [data-access-all], [data-access-save]'));
    await who(page).getByRole('button', { name: 'Close' }).click();
    await back(page).click();
    await expect(title(page)).toHaveText('Phones');
    await back(page).click();
    await expect(title(page)).toHaveText('Settings');

    await kindLink(page, 'browser').click();
    await big(dialog(page).locator('.sharing__lists void-tabs-trigger'), 48);
    await dialog(page).locator('.sharing__lists void-tabs-trigger[value="browser"]').click();
    await expect(dialog(page).getByRole('button', { name: 'New browser' })).toBeVisible();
    await row(page, 'browser:bgr_1').click();
    await dialog(page).getByRole('button', { name: 'More actions for Browser 1' }).click();
    await page.locator('void-dropdown-menu-item[value="remove"]').click();
    await page.locator('[data-action="confirm-remove"]').click();
    await expect(title(page)).toHaveText('Browsers and tabs');
  });
});

/** The fort can't say who can use anything. */
async function openUnread(page: Page, scheme?: 'light' | 'dark', status?: Partial<Status>): Promise<void> {
  await start(page, scheme, status);
  await page.evaluate(() => { (window as any).__refuseReads = 'The Fort is not available.'; });
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await dialog(page).locator('void-tabs-trigger[value="sharing"]').click();
}
const unread = (page: Page) => dialog(page).locator('[data-list-failed]');
const DENIED = "Can't open the phone: permission denied";

for (const width of [1440, 390]) {
  test(`says once that no list can be loaded, and loads all of them again (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openUnread(page, 'dark', { devices: DEVICES.map((d) => (d.serial === 'P7' ? { ...d, last_error: DENIED } : d)) });
    if (width === 390) await kindLink(page, 'adb').click();
    await expect(unread(page)).toHaveCount(1);
    await expect(unread(page)).toContainText('Could not load who can use these phones.');
    const line = (await unread(page).boundingBox())!;
    const field = (await dialog(page).locator('.sharing-list__tools').boundingBox())!;
    expect([line.x, line.width]).toEqual([field.x, field.width]);
    expect(line.y).toBeGreaterThan(field.y + field.height);
    expect(line.y + line.height).toBeLessThan((await dialog(page).locator('.sharing-list__scroll').boundingBox())!.y);
    await expect(dialog(page).getByRole('button', { name: /^Try again/ })).toHaveCount(1);
    await expect(dialog(page).locator('[data-device-who]')).toHaveCount(0);
    await expect(row(page, 'usb:P7').locator('[data-device-error]')).toHaveText(width === 390 ? 'Not available' : DENIED);
    await page.evaluate(() => { (window as any).__refuseReads = ''; });
    await unread(page).getByRole('button', { name: 'Try again' }).click();
    await expect(unread(page)).toHaveCount(0);
    if (width === 1440) await expect(row(page, 'usb:P8').locator('[data-device-who]')).toHaveText('mobile-tester, +2');
  });
}

const SIZES = { 1440: { width: 1440, height: 900 }, 390: { width: 390, height: 844 } };
for (const scheme of ['dark', 'light'] as const) {
  for (const size of [1440, 390] as const) {
    test.describe(`screenshots (${scheme}, ${size})`, () => {
      test.skip(!process.env.SCREENSHOT_DIR, 'SCREENSHOT_DIR not set');
      test.use({ viewport: SIZES[size] });
      const narrow = size === 390;
      const take = (page: Page, name: string) => shot(page, `${name}-${size}-${scheme}`);
      const dialogShots = async (page: Page, name: string) => {
        await expect(entries(page).first()).toBeVisible();
        await take(page, `${name}-allowed-nothing-ticked`);
        await entries(page).nth(1).click();
        await entries(page).nth(3).click();
        await take(page, `${name}-allowed`);
        await showTab(page, 'agent');
        await search(page, 'helper');
        await entries(page).nth(0).click();
        await entries(page).nth(1).click();
        await take(page, `${name}-add-agents`);
        await showTab(page, 'team');
        await entries(page).nth(0).click();
        await entries(page).nth(2).click();
        await take(page, `${name}-add-teams`);
      };

      test('lists and a phone', async ({ page }) => {
        await openSharing(page, scheme);
        if (narrow) await take(page, 'sharing');
        for (const kind of ['serial', 'browser', 'adb']) {
          await kindLink(page, kind).click();
          await expect(dialog(page).locator('[data-device]').first()).toBeVisible();
          await take(page, `list-${kind === 'browser' ? 'tabs' : kind === 'adb' ? 'phones' : 'serial-ports'}`);
          if (kind === 'browser') {
            await dialog(page).locator('.sharing__lists void-tabs-trigger[value="browser"]').click();
            await take(page, 'list-browsers');
          }
          if (kind === 'browser' && narrow) {
            await row(page, 'browser:bgr_10').click();
            await dialog(page).getByRole('button', { name: /More actions/ }).click();
            await take(page, 'browser-page-menu');
            await page.keyboard.press('Escape');
            await dialog(page).getByRole('button', { name: 'Back' }).click();
          } else if (kind === 'browser') {
            await row(page, 'browser:bgr_1').getByRole('button', { name: /More actions/ }).click();
            await take(page, 'browser-menu');
            await page.keyboard.press('Escape');
          }
          if (narrow && kind !== 'adb') await dialog(page).getByRole('button', { name: 'Back' }).click();
        }
        if (narrow) {
          await row(page, 'usb:P8').click();
          await take(page, 'device');
          await dialog(page).getByRole('button', { name: 'Back' }).click();
          await row(page, 'usb:P7').click();
          await dialog(page).locator('[data-device-who]').click();
        } else {
          await editAccess(page, 'usb:P7');
        }
        await dialogShots(page, 'who-phone');
      });

      test('a tab, from Chrome', async ({ page }) => {
        await start(page, scheme);
        await page.evaluate(() => (window as any).__host.emit('workfort://open-settings', { device: 'browser:tab_7' }));
        await dialogShots(page, 'who-tab');
      });

      test('sharing is off', async ({ page }) => {
        const none = { phones_enabled: false, serial_enabled: false, browsers_enabled: false };
        await openSharing(page, scheme, { ...none, devices: DEVICES.map((d) => ({ ...d, ...off, lease: null, last_error: null })) });
        await take(page, 'off-all');
        if (narrow) await kindLink(page, 'adb').click();
        if (narrow) await take(page, 'off-phones');
        await dialog(page).getByRole('switch', { name: 'Share phones with the Fort' }).click();
        await expect(dialog(page).locator('[data-device]')).toHaveCount(10);
        await take(page, 'just-switched-on');
        if (!narrow) return;
        await row(page, 'usb:P8').click();
        await take(page, 'off-device');
      });

      test('lists that could not be loaded', async ({ page }) => {
        await openUnread(page, scheme, { devices: DEVICES.map((d) => (d.serial === 'P7' ? { ...d, last_error: DENIED } : d)) });
        if (narrow) await kindLink(page, 'adb').click();
        await expect(unread(page)).toBeVisible();
        await take(page, 'lists-not-loaded');
      });

      test('an empty list', async ({ page }) => {
        await openSharing(page, scheme, { devices: [] });
        await kindLink(page, 'browser').click();
        await take(page, 'empty-tabs');
      });
    });
  }
}
