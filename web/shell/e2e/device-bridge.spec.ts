// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > General in the desktop shell, with the app's commands and the fort's
 * Hive mocked: each shared phone has its own row, says who is using it, and can
 * be disconnected. Under it are the agents and teams that may use it.
 *
 * Set `SCREENSHOT_DIR` to also save the screens in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const BUSY =
  'Another program is using this phone (for example adb on this computer). Close it to share the phone.';

const phone = (id: string, label: string, over: object = {}) => ({
  local_id: `usb:${id}`,
  kind: 'adb',
  serial: id,
  label,
  enabled: true,
  device_id: `rdev_${id}`,
  lease: null,
  streaming: false,
  last_error: null,
  busy: false,
  ...over,
});

const PORT_BUSY = 'screen (PID 81274) is using this serial port. Close it to share the serial port.';
const port = (id: string, label: string, over: object = {}) => phone(id, label, { local_id: `serial:${id}`, kind: 'serial', ...over });

const STATUS = {
  enabled: true,
  phones_enabled: true,
  serial_enabled: true,
  browsers_enabled: true,
  connection: 'connected',
  error: null,
  local_listen: null,
  devices: [
    phone('A', 'Pixel 5', { lease: { lease_id: 'l1', lessee: 'hive', vm_id: 'vm-0', lent_by: 'kazw' } }),
    phone('B', 'Pixel 8'),
    phone('C', 'Galaxy S24', { last_error: BUSY, busy: true }),
    port('10c4:ea60:AB12', 'CP2102 USB to UART Bridge Controller (ttyUSB0)', { lease: null }),
    port('session:k3', 'USB Serial (ttyUSB1)', { session_only: true, last_error: PORT_BUSY, busy: true }),
  ],
};

type BridgeStatus = Omit<typeof STATUS, 'devices'> & { devices: { local_id: string; serial: string }[] };

const TEAMS = ['Scope', 'Nexus', 'Flow', 'Hive', 'Sharkfin', 'Combine', 'Pylon', 'Adjutant', 'Voidable', 'Allot'];
const ROLES = ['Lead', 'Dev', 'Reviewer', 'Tester', 'Docs', 'Release'];
/** 1,200 agents. */
const AGENTS = Array.from({ length: 1200 }, (_, i) => {
  const round = Math.floor(i / 60);
  return {
    ID: `agent-${i}`,
    Name: `${TEAMS[i % 10]} ${ROLES[Math.floor(i / 10) % 6]}${round ? ` ${round + 1}` : ''}`,
    TeamID: `team-${i % 10}`,
    NexusVMID: `vm-${i}`,
  };
});
const DIRECTORY = {
  etag: '1',
  teams: TEAMS.map((name, i) => ({ id: `team-${i}`, slug: name.toLowerCase(), display_name: `${name} team` })),
};

/** Plays the desktop app: its commands change the status and announce it, as Nexus does over the tunnel. */
function mockDeviceBridge(status: BridgeStatus): void {
  const w = window as any;
  const { fetch } = window;
  // Nexus's end of the lease, which nobody is to see.
  const lent = (status.devices[0] as any).lease;
  if (lent) lent.expires_at = new Date(Date.now() + 3_600_000).toISOString();
  w.__leaseCalls = [];
  w.__grantCalls = [];
  const change = (deviceId: string, lease: (old: any) => unknown) => {
    const devices = status.devices.map((d: any) => (d.device_id === deviceId ? { ...d, lease: lease(d.lease) } : d));
    status = { ...status, devices };
    w.__host.emit('workfort://device-bridge-status', status);
    return null;
  };
  // The fort's side of what the page writes.
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method === 'GET') return fetch(input, init);
    if (/\/hive\/v1\/me\/devices\/adb\/[^/]+\/grants$/.test(path)) {
      const grants = method === 'DELETE' ? [] : JSON.parse(String(init!.body)).grants;
      w.__grantCalls.push({ method, path, grants });
      return method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ kind: 'adb', serial: 'A', grants });
    }
    return fetch(input, init);
  };
  const lease = (cmd: string, run: (args: any) => unknown) => (args: any) => {
    w.__leaseCalls.push({ cmd, ...args });
    return run(args);
  };
  const update = (next: object) => {
    status = { ...status, ...next };
    w.__host.emit('workfort://device-bridge-status', status);
    return status;
  };
  Object.assign(w.__host.commands, {
    set_device_kind_enabled: ({ kind, enabled }: any) => update({ [kind === 'adb' ? 'phones_enabled' : 'serial_enabled']: enabled }),
    // Off ends the use of the device and takes it out of the fort.
    set_device_sharing_enabled: ({ localId, enabled }: any) => update({
      devices: status.devices.map((d) =>
        (d.local_id === localId ? { ...d, enabled, lease: null, last_error: null, busy: false, device_id: enabled ? `rdev_${d.serial}` : null } : d)),
    }),
    get_device_bridge_status: () => status,
    show_devices: (devices: typeof status.devices) => update({ devices }),
    lend_device_locally: lease('lend_device_locally', () => null),
    take_back_local_device: lease('take_back_local_device', () => null),
    // As Nexus: it names the VM's owner, not the agent.
    lend_device: lease('lend_device', (args) => change(args.deviceId, () => ({ lease_id: 'l9', lessee: 'hive', vm_id: args.vmId, lent_by: 'kazw', ...(args.seconds ? { expires_at: new Date(Date.now() + args.seconds * 1000).toISOString() } : { until_revoked: true }) }))),
    take_back_device: lease('take_back_device', (args) => change(args.deviceId, () => null)),
  });
}

async function openSettings(page: Page, scheme: 'light' | 'dark', status: BridgeStatus = STATUS): Promise<void> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  const json: Record<string, () => unknown> = {
    '/hive/v1/agents': () => AGENTS,
    '/hive/v1/directory/teams': () => DIRECTORY,
    '/hive/v1/me/devices/adb/A/grants': () => ({
      owner: 'kazw', kind: 'adb', serial: 'A',
      grants: [
        ...['agent-0', 'agent-61', 'agent-gone'].map((id) => ({ kind: 'agent', id, created_by: 'kazw' })),
        ...['team-2', 'team-3'].map((id) => ({ kind: 'team', id, created_by: 'kazw' })),
      ],
    }),
    '/hive/v1/me/devices/adb/B/grants': () => ({ owner: 'kazw', kind: 'adb', serial: 'B' }),
    '/hive/v1/me/devices/browser/bgr_1/grants': () => ({ owner: 'kazw', kind: 'browser', serial: 'bgr_1' }),
    '/hive/v1/me/devices/browser/bgr_2/grants': () => ({
      owner: 'kazw', kind: 'browser', serial: 'bgr_2', grants: [{ kind: 'agent', id: 'agent-61', created_by: 'kazw' }],
    }),
    '/hive/v1/me/devices/browser/bgr_3/grants': () => ({ owner: 'kazw', kind: 'browser', serial: 'bgr_3' }),
    '/hive/v1/me/devices/serial/10c4%3Aea60%3AAB12/grants': () => ({ owner: 'kazw', kind: 'serial', serial: '10c4:ea60:AB12' }),
  };
  await page.route(
    (url) => url.pathname.replace('/forts/default/api', '') in json && url.pathname.startsWith('/forts/default/api/'),
    (route) => route.fulfill({ json: json[new URL(route.request().url()).pathname.replace('/forts/default/api', '')]!() }),
  );
  await page.addInitScript(mockDeviceBridge, status);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByText('Settings…').click();
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  // Let the dialog's opening animation finish.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${dir}/${name}.png` });
}

const row = (page: Page, id: string) => page.locator(`[data-device-bridge-device="usb:${id}"]`);
const use = (page: Page, id: string) => row(page, id).locator('[data-device-bridge-use]');
/** By class: the dialog role sits in the element's shadow root, without its content. */
const accessDialog = (page: Page, title: string) =>
  page.locator('.device-dialog').filter({ has: page.locator('void-dialog-title', { hasText: title }) });
const leaseCalls = (page: Page) => page.evaluate(() => (window as any).__leaseCalls);

test.use({ viewport: { width: 1000, height: 800 } });

for (const scheme of ['light', 'dark'] as const) {
  test(`says who is using a phone and disconnects them, without lending (${scheme})`, async ({ page }) => {
    await openSettings(page, scheme);
    await row(page, 'C').scrollIntoViewIfNeeded();
    // Hive's name for the VM's agent, not the VM's owner.
    await expect(use(page, 'A')).toHaveText('In use by Scope Lead');
    await expect(use(page, 'B')).toHaveText('Ready');
    await expect(row(page, 'C').locator('[data-device-bridge-error="usb:C"]')).toHaveText(BUSY);
    await expect(row(page, 'B').locator('[data-device-bridge-error]')).toHaveCount(0);
    await expect(row(page, 'B').getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /lend|extend|take back/i })).toHaveCount(0);
    await expect(page.getByText('Default loan duration')).toHaveCount(0);
    await shot(page, `use-1-settings-${scheme}`);

    await row(page, 'A').getByRole('button', { name: 'Disconnect Pixel 5' }).click();
    await expect(use(page, 'A')).toHaveText('Ready');
    await expect(row(page, 'A').getByRole('button')).toHaveCount(0);
    expect(await leaseCalls(page)).toEqual([{ cmd: 'take_back_device', deviceId: 'rdev_A' }]);
  });
}

test.describe('serial ports', () => {
  test.use({ viewport: { width: 1000, height: 1100 } });
  for (const scheme of ['light', 'dark'] as const) {
    test(`shows serial ports under the phones (${scheme})`, async ({ page }) => {
      await openSettings(page, scheme);
      const ports = page.locator('[data-device-bridge-device^="serial:"]');
      await expect(page.getByRole('heading', { name: 'Serial ports' })).toHaveCount(0);
      await expect(ports).toHaveCount(2);
      await expect(ports.last()).toContainText('No unique hardware ID. Access lasts for this session only.');
      await expect(ports.last()).toContainText(PORT_BUSY);
      await expect(page.locator('[data-device-access="serial:session:k3"]')).toHaveCount(0);
      await expect(access(page, '10c4:ea60:AB12', 'serial')).toContainText('None. Only you can use this serial port.');
      await ports.last().scrollIntoViewIfNeeded();
      await shot(page, `serial-1-settings-${scheme}`);
      // One of each, without anything wrong.
      await page.evaluate((status) => (window as any).__host.emit('workfort://device-bridge-status', status), {
        ...STATUS, devices: [STATUS.devices[1], STATUS.devices[3]],
      });
      await expect(page.locator('[data-device-bridge-device]')).toHaveCount(2);
      await ports.last().scrollIntoViewIfNeeded();
      await shot(page, `serial-2-both-${scheme}`);
    });
  }
});

/** Only an app that can run isolated browsers has these commands. */
const withBrowsers = (page: Page) => page.addInitScript(() => {
  let boot: any;
  Object.defineProperty(window, '__WORKFORT_HOST__', {
    configurable: true, get: () => boot,
    set: (b) => { boot = { ...b, capabilities: [...b.capabilities, 'new_browser_open', 'remove_browser'] }; },
  });
});

test.describe('switches', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const PHONES = 'Share USB phones with the Fort';
  const PORTS = 'Share serial ports with the Fort';
  const flip = (page: Page, name: string) => page.getByRole('switch', { name, exact: true }).click();
  const right = async (page: Page, selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    return Math.round(box.x + box.width);
  };

  test('for all phones, all serial ports and each device', async ({ page }) => {
    // Only an app with this command has the button for a new browser.
    await page.addInitScript(() => {
      let boot: any;
      Object.defineProperty(window, '__WORKFORT_HOST__', {
        configurable: true, get: () => boot,
        set: (b) => { boot = { ...b, capabilities: [...b.capabilities, 'new_browser_open'] }; },
      });
    });
    await openSettings(page, 'dark');
    const devices = page.locator('[data-device-bridge-device]');
    const browsers = page.locator('[data-group="browsers"]');
    // The two phones and the port of the picture.
    await page.evaluate((status) => (window as any).__host.commands.show_devices(status), [STATUS.devices[0], STATUS.devices[1], STATUS.devices[3]]);
    await expect(devices).toHaveCount(3);
    await flip(page, 'Share Pixel 8 with the Fort');
    await expect(use(page, 'B')).toHaveText('Not shared');
    await expect(access(page, 'B')).toHaveCount(0);
    await expect(use(page, 'A')).toHaveText('In use by Scope Lead');
    await expect(access(page, 'A')).toContainText('Scope Lead, Nexus Lead 2');

    // Every switch is in one column, with Disconnect to the left of it on the same line.
    const edge = await right(page, `void-switch[aria-label="${PHONES}"]`);
    for (const name of [PORTS, 'Share Pixel 5 with the Fort', 'Share Pixel 8 with the Fort', `Share ${STATUS.devices[3]!.label} with the Fort`]) {
      expect(await right(page, `void-switch[aria-label="${name}"]`), name).toBe(edge);
    }
    const disconnect = (await row(page, 'A').getByRole('button', { name: 'Disconnect Pixel 5' }).boundingBox())!;
    const own = (await row(page, 'A').locator('void-switch').boundingBox())!;
    expect(own.x - disconnect.x - disconnect.width).toBeGreaterThan(0);
    expect(own.x - disconnect.x - disconnect.width).toBeLessThan(32);
    expect(Math.abs(own.y + own.height / 2 - disconnect.y - disconnect.height / 2)).toBeLessThan(4);
    await page.locator('[data-group="phones"]').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await shot(page, 'settings-devices-toggles-1440-dark');

    await flip(page, PHONES);
    await expect(devices).toHaveCount(1);
    await expect(page.locator('[data-device-bridge="adb"]')).toContainText('Off. USB phones stay on this computer only.');
    await flip(page, PORTS);
    await expect(devices).toHaveCount(0);
    await expect(page.locator('[data-device-bridge="serial"]')).toContainText('Off. Serial ports stay on this computer only.');
    await expect(browsers.getByRole('button', { name: 'New browser' })).toBeVisible();
    await browsers.scrollIntoViewIfNeeded();
    await shot(page, 'settings-devices-both-off-1440-dark');

    await flip(page, PHONES);
    await flip(page, PORTS);
    await expect(devices).toHaveCount(3);
    await expect(use(page, 'B')).toHaveText('Not shared');
    await expect(use(page, 'A')).toHaveText('In use by Scope Lead');
  });
});

test.describe('switches of browsers', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  test('turn one browser off, whatever phones and serial ports are', async ({ page }) => {
    await withBrowsers(page);
    await openSettings(page, 'dark');
    const browser = (id: string, over: object = {}) => phone(id, `Isolated browser ${id.slice(4)}`, { local_id: `browser:${id}`, kind: 'browser', browser: { origins: [`https://${id.replace('_', '-')}.example`], allow_any_origin: false, term: 'session' }, ...over });
    await page.evaluate((devices) => (window as any).__host.commands.show_devices(devices), [
      STATUS.devices[1], STATUS.devices[3],
      browser('bgr_1', { lease: { lease_id: 'l2', lessee: 'hive', vm_id: 'vm-0' } }), browser('bgr_2'),
    ]);
    const frame = page.locator('[data-group="browsers"]');
    const of = (id: string) => frame.locator(`[data-device-bridge-device="browser:${id}"]`);
    await expect(of('bgr_1')).toContainText('In use by Scope Lead');
    await of('bgr_2').getByRole('switch').click();
    await expect(of('bgr_2')).toContainText('Not shared');
    await expect(access(page, 'bgr_2', 'browser')).toHaveCount(0);

    // The same column as the other switches, and Disconnect to the left on the same line.
    const box = async (l: ReturnType<Page['locator']>) => (await l.boundingBox())!;
    const edge = async (l: ReturnType<Page['locator']>) => { const b = await box(l); return Math.round(b.x + b.width); };
    const all = await edge(page.locator('[data-device-bridge="adb"] void-switch'));
    for (const id of ['bgr_1', 'bgr_2']) expect(await edge(of(id).locator('void-switch')), id).toBe(all);
    const [button, own] = [await box(of('bgr_1').getByRole('button', { name: 'Disconnect Isolated browser 1' })), await box(of('bgr_1').locator('void-switch'))];
    const menu = await box(of('bgr_1').getByRole('button', { name: 'More actions for Isolated browser 1' }));
    expect(button.x + button.width).toBeLessThan(menu.x);
    expect(menu.x + menu.width).toBeLessThan(own.x);
    expect(Math.abs(own.y + own.height / 2 - menu.y - menu.height / 2)).toBeLessThan(4);
    await expect(of('bgr_2').getByRole('button', { name: 'More actions for Isolated browser 2' })).toBeVisible();
    expect(Math.abs(own.y + own.height / 2 - button.y - button.height / 2)).toBeLessThan(4);
    await frame.getByRole('button', { name: 'New browser' }).scrollIntoViewIfNeeded();
    await shot(page, 'settings-browsers-toggles-1440-dark');

    for (const name of ['Share USB phones with the Fort', 'Share serial ports with the Fort']) await page.getByRole('switch', { name, exact: true }).click();
    await expect(page.locator('[data-device-bridge-device]')).toHaveCount(2);
    await expect(of('bgr_1')).toContainText('In use by Scope Lead');
    await expect(of('bgr_2')).toContainText('Not shared');
    await of('bgr_2').getByRole('switch').click();
    await expect(of('bgr_2')).toContainText('Ready');
    await expect(access(page, 'bgr_2', 'browser')).toContainText('Nexus Lead 2');
  });
});

test('lists a device that is off without telling the fort about it', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/me/devices/')) asked.push(new URL(r.url()).pathname); });
  // The switch of each kind is on, and no device's.
  const devices = STATUS.devices.map((d) => ({ ...d, enabled: false, device_id: null, lease: null, last_error: null, busy: false }));
  await openSettings(page, 'dark', { ...STATUS, connection: 'disabled', devices });
  await expect(page.locator('[data-device-bridge-device]')).toHaveCount(STATUS.devices.length);
  for (const id of ['A', 'B', 'C']) await expect(use(page, id)).toHaveText('Not shared');
  await expect(page.locator('[data-device-access]')).toHaveCount(0);
  await shot(page, 'settings-devices-all-off-dark');
  expect(asked).toEqual([]);
});

test('shares a phone with local containers', async ({ page }) => {
  await openSettings(page, 'dark');
  const local = (over: object) => page.evaluate((status) => (window as any).__host.emit('workfort://device-bridge-status', status), {
    ...STATUS, connection: 'no_nexus', local_listen: '172.17.0.1:15555', devices: [phone('B', 'Pixel 8', { device_id: null, ...over })],
  });
  await local({});
  await row(page, 'B').getByRole('button', { name: 'Share locally: Pixel 8' }).click();
  await local({ lease: { lease_id: 'local-1', lessee: 'local containers', local: true, until_revoked: true } });
  await expect(use(page, 'B')).toHaveText('In use by local containers');
  await shot(page, 'local-1-dark');
  await row(page, 'B').getByRole('button', { name: 'Stop local share: Pixel 8' }).click();
  await local({ enabled: false });
  await expect(use(page, 'B')).toHaveText('Not shared');
  await expect(row(page, 'B').getByRole('button')).toHaveCount(0);
  expect(await leaseCalls(page)).toEqual([
    { cmd: 'lend_device_locally', localId: 'usb:B', untilRevoked: true },
    { cmd: 'take_back_local_device', localId: 'usb:B' },
  ]);
});

const access = (page: Page, id: string, bus = 'usb') => page.locator(`[data-device-access="${bus}:${id}"]`);
const grantCalls = (page: Page) => page.evaluate(() => (window as any).__grantCalls);
async function openAccess(page: Page, id: string, label: string) {
  await access(page, id).getByRole('button', { name: new RegExp(`access to ${label}`) }).click();
  return accessDialog(page, `Who can use ${label}`);
}

for (const scheme of ['light', 'dark'] as const) {
  test(`says who may use a phone, and changes it (${scheme})`, async ({ page }) => {
    await openSettings(page, scheme);
    // Not mocked for the third phone: its failure leaves the others alone.
    await expect(access(page, 'C')).toContainText('Could not load them.');
    await expect(access(page, 'A')).toContainText('Scope Lead, Nexus Lead 2, agent-gone and 2 more');
    await expect(access(page, 'B')).toContainText('None. Only you can use this phone.');
    await access(page, 'C').scrollIntoViewIfNeeded();
    await shot(page, `access-1-settings-${scheme}`);

    const dialog = await openAccess(page, 'B', 'Pixel 8');
    await expect(dialog.locator('[data-access-count]')).toHaveText('Showing 5 of 1,200 agents. Search to find the others.');
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await shot(page, `access-2-none-${scheme}`);
    await dialog.getByRole('searchbox').fill('scope lead 7');
    await dialog.getByRole('button', { name: 'Add Scope Lead 7' }).click();
    await dialog.getByRole('searchbox').fill('');
    await dialog.getByRole('radio', { name: 'Teams' }).click();
    await expect(dialog.locator('[data-access-count]')).toHaveText('Showing 5 of 10 teams. Search to find the others.');
    await dialog.getByRole('button', { name: 'Add Flow team' }).click();
    await expect(dialog.locator('[data-access-summary]')).toHaveText('2 to add. Nothing changes until you save.');
    // The buttons line up at the end of the rows.
    const ends = await dialog.locator('[data-access-results] [data-grantee]').evaluateAll((rows) =>
      rows.map((r) => Math.round(r.getBoundingClientRect().right - r.querySelector('void-button')!.getBoundingClientRect().right)));
    expect(Math.max(...ends)).toBeLessThan(24);
    await shot(page, `access-3-adding-${scheme}`);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(access(page, 'B')).toContainText('Scope Lead 7, Flow team (team)');

    const edit = await openAccess(page, 'A', 'Pixel 5');
    await edit.locator('[data-access-allowed]').getByRole('button', { name: 'Remove Scope Lead' }).click();
    await expect(edit.locator('[data-access-summary]')).toHaveText('1 to remove. Nothing changes until you save.');
    await shot(page, `access-4-edit-${scheme}`);
    await edit.getByRole('button', { name: 'Remove all', exact: true }).click();
    await shot(page, `access-5-clear-${scheme}`);
    await edit.getByRole('button', { name: 'Remove all access' }).click();
    await expect(access(page, 'A')).toContainText('None. Only you can use this phone.');
    expect(await grantCalls(page)).toEqual([
      {
        method: 'PUT', path: '/forts/default/api/hive/v1/me/devices/adb/B/grants',
        grants: [{ kind: 'agent', id: 'agent-360' }, { kind: 'team', id: 'team-2' }],
      },
      { method: 'DELETE', path: '/forts/default/api/hive/v1/me/devices/adb/A/grants', grants: [] },
    ]);
  });
}

test.describe('narrow window, allow-list', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('the rows and the dialog fit', async ({ page }) => {
    await openSettings(page, 'dark');
    await expect(access(page, 'A')).toContainText('Scope Lead, Nexus Lead 2');
    await access(page, 'C').scrollIntoViewIfNeeded();
    await shot(page, 'access-6-settings-narrow-dark');
    // Disconnect stays beside the switch, which stays at the end of the row.
    await row(page, 'A').scrollIntoViewIfNeeded();
    const box = async (selector: string) => (await row(page, 'A').locator(selector).boundingBox())!;
    const [whole, button, own] = [(await row(page, 'A').boundingBox())!, await box('void-button'), await box('void-switch')];
    expect(whole.x + whole.width - own.x - own.width).toBeLessThan(2);
    expect(button.x + button.width).toBeLessThan(own.x);
    expect(Math.abs(own.y + own.height / 2 - button.y - button.height / 2)).toBeLessThan(4);
    await shot(page, 'access-8-disconnect-narrow-dark');
    const dialog = await openAccess(page, 'A', 'Pixel 5');
    await expect(dialog.locator('[data-access-count]')).toContainText('Showing 5 of 1,200 agents.');
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeInViewport({ ratio: 1 });
    await shot(page, 'access-7-dialog-narrow-dark');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});

for (const scheme of ['light', 'dark'] as const) {
  test(`opens the app's window for a new browser (${scheme})`, async ({ page }) => {
    await withBrowsers(page);
    await openSettings(page, scheme);
    await page.evaluate((status) => (window as any).__host.emit('workfort://device-bridge-status', status), {
      ...STATUS, devices: [STATUS.devices[3], phone('bgr_1', 'Isolated browser 1', { local_id: 'browser:bgr_1', kind: 'browser' })],
    });
    await expect(page.getByRole('heading', { name: 'Browsers for agents' })).toBeVisible();
    await expect(access(page, 'bgr_1', 'browser')).toContainText('None. Only you can use this browser.');
    const button = page.getByRole('button', { name: 'New browser' });
    // As high as Voidable's normal button, not its small one.
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(30);
    await button.scrollIntoViewIfNeeded();
    await shot(page, `new-browser-0-settings-${scheme}`);
    await button.click();
    const calls = await page.evaluate(() => (window as any).__host.calls.filter((c: any) => c.cmd.startsWith('new_browser')).map((c: any) => c.cmd));
    expect(calls).toEqual(['new_browser_open']);
  });
}

const isolated = (id: string, browser: object) => phone(id, `Isolated browser ${id.slice(4)}`, { local_id: `browser:${id}`, kind: 'browser', browser });

test.describe('isolated browsers', () => {
  test.use({ locale: 'en-US', timezoneId: 'America/Denver' });
  for (const [scheme, width] of [['light', 1000], ['dark', 1000], ['dark', 390]] as const) {
    test(`tells them apart, and changes or removes each (${scheme}, ${width})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.addInitScript(() => localStorage.setItem('wf-clock', 'h12'));
      await withBrowsers(page);
      await openSettings(page, scheme);
      // The harness has its own clock by now.
      await page.clock.setSystemTime(new Date('2026-12-31T12:00:00Z'));
      const devices = [
        port('session:k3', 'USB Serial (ttyUSB1)', { session_only: true }),
        {
          ...isolated('bgr_1', { origins: ['https://shop.example', 'https://pay.example'], allow_any_origin: false, term: 'session' }),
          lease: { lease_id: 'l2', lessee: 'hive', vm_id: 'vm-0', lent_by: 'kazw' },
        },
        isolated('bgr_2', { origins: [], allow_any_origin: true, term: 'until', expires_at: '2027-02-01T01:30:00Z' }),
        isolated('bgr_3', { origins: ['https://shop.example'], allow_any_origin: false, term: 'until_revoked' }),
      ];
      // The app closes the browser, and announces the list without it.
      await page.evaluate(({ status, devices }) => {
        const host = (window as any).__host;
        const announce = () => host.emit('workfort://device-bridge-status', { ...status, devices });
        host.commands.remove_browser = ({ localId }: { localId: string }) => {
          devices = devices.filter((d) => d.local_id !== localId);
          announce();
          return null;
        };
        announce();
      }, { status: STATUS, devices });

      const summaries = page.locator('[data-browser-summary]');
      await expect(summaries).toHaveText([
        'shop.example, pay.example. Until the browser closes.',
        /^Any website\. Until January 31, 6:30\sPM\.$/u,
        'shop.example. Until you remove it.',
      ]);
      // The serial port without an ID has no allow-list. The browser has one, though it ends with the session too.
      await expect(page.locator('[data-device-bridge-session]')).toHaveCount(1);
      await expect(page.locator('[data-device-access="serial:session:k3"]')).toHaveCount(0);
      await access(page, 'bgr_1', 'browser').getByRole('button', { name: 'Edit access to Isolated browser 1' }).click();
      const dialog = accessDialog(page, 'Who can use Isolated browser 1');
      await expect(dialog.locator('[data-access-count]')).toContainText('of 1,200 agents');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);

      // The heading at the top, so that every browser below it shows.
      await page.getByRole('heading', { name: 'Browsers for agents' }).evaluate((h) => h.scrollIntoView({ block: 'start' }));
      const browser = (id: string) => page.locator(`[data-device-bridge-device="browser:${id}"]`);
      await expect(browser('bgr_1').locator('void-state')).toHaveText('In use by Scope Lead');
      await expect(browser('bgr_2').locator('void-state')).toHaveText('Ready');
      const more = browser('bgr_2').getByRole('button', { name: 'More actions for Isolated browser 2' });
      const remove = browser('bgr_2').locator('[data-action="remove"]');
      await more.click();
      await expect(remove).toBeVisible();
      await expect(remove).toHaveText('Remove');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // The switches are in one column, also of a browser in use.
      const ends = await page.locator('[data-group="browsers"] void-switch').evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().right)));
      expect(ends).toHaveLength(3);
      expect(new Set(ends).size).toBe(1);
      // Each is beside its browser's name. On a phone, who uses it and the buttons are below both.
      for (const id of ['bgr_1', 'bgr_2', 'bgr_3']) {
        const box = async (selector: string) => (await browser(id).locator(selector).boundingBox())!;
        const [text, own, actions] = [await box('void-row-text'), await box('void-switch'), await box('void-actions')];
        expect(Math.abs(own.y + own.height / 2 - text.y - text.height / 2)).toBeLessThan(4);
        if (width === 390 && id === 'bgr_1') expect(actions.y).toBeGreaterThanOrEqual(Math.max(text.y + text.height, own.y + own.height));
        else expect(actions.x + actions.width).toBeLessThan(own.x);
      }
      await shot(page, `browsers-1-menu-${scheme}-${width}`);
      await page.keyboard.press('Escape');
      await expect(remove).toBeHidden();
      await shot(page, `browsers-0-in-use-${scheme}-${width}`);

      // An agent may be working in it, so it asks first.
      const removeCalls = () => page.evaluate(() => (window as any).__host.calls.filter((c: any) => c.cmd === 'remove_browser'));
      const warning = page.locator('[data-dialog="remove-browser"]');
      await browser('bgr_1').getByRole('button', { name: 'More actions for Isolated browser 1' }).click();
      await browser('bgr_1').locator('[data-action="remove"]').click();
      await expect(warning.getByText('Remove Isolated browser 1?')).toBeVisible();
      await expect(warning).toContainText(/This browser can open shop\.example, pay\.example\.\s+It closes right away, and agents can't use it anymore\./);
      await shot(page, `browsers-2-warning-${scheme}-${width}`);
      await warning.getByRole('button', { name: 'Cancel' }).click();
      await expect(warning.getByText('Remove Isolated browser 1?')).toBeHidden();
      await expect(summaries).toHaveCount(3);
      expect(await removeCalls()).toHaveLength(0);
      await more.click();
      await remove.click();
      await expect(warning.getByText('Remove Isolated browser 2?')).toBeVisible();
      await expect(warning).toContainText('This browser can open any website.');
      await warning.getByRole('button', { name: 'Remove' }).click();
      await expect(summaries).toHaveText(['shop.example, pay.example. Until the browser closes.', 'shop.example. Until you remove it.']);
      const calls = await removeCalls();
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls[0])).toContain('browser:bgr_2');
      // Settings stays open.
      await expect(page.getByRole('heading', { name: 'Browsers for agents' })).toBeVisible();
      await shot(page, `browsers-3-removed-${scheme}-${width}`);
    });
  }
});

test.describe('a shared tab', () => {
  test.use({ locale: 'en-US', timezoneId: 'America/Denver' });
  for (const [scheme, width] of [['light', 1440], ['dark', 1440], ['light', 390], ['dark', 390]] as const) {
    test(`goes to the agent that the user chooses (${scheme}, ${width})`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await withBrowsers(page);
      await openSettings(page, scheme);
      await page.clock.setSystemTime(new Date('2026-12-31T18:30:00Z'));
      const title = 'Internal testing: release 0.183.1 | WorkFort | Play Console';
      await page.evaluate((devices) => (window as any).__host.commands.show_devices(devices), [
        port('session:k3', 'USB Serial (ttyUSB1)', { session_only: true }),
        phone('tab_1', 'Shared browser tab', { local_id: 'browser:tab_1', kind: 'browser', session_only: true, page_title: title }),
        phone('tab_2', 'Shared browser tab', { local_id: 'browser:tab_2', kind: 'browser', session_only: true }),
      ]);
      const device = (id: string) => page.locator(`[data-device-bridge-device="${id}"]`);
      const tab = device('browser:tab_1');
      const serial = device('serial:session:k3');
      const choose = tab.getByRole('button', { name: `Choose agent for ${title}` });
      const dialog = accessDialog(page, 'Choose an agent');
      const count = dialog.locator('[data-lend-count]');
      const bottom = () => page.locator('[data-group="browsers"]').evaluate((el) => el.scrollIntoView({ block: 'end' }));
      const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(tab.locator('void-state')).toHaveText('Ready');
      await bottom();
      await fits();
      await shot(page, `lend-0-row-${scheme}-${width}`);

      await choose.click();
      await expect(count).toHaveText('Showing 5 of 1,200 agents. Search to find the others.');
      await expect(dialog).toContainText(`${title}. Only the agent you choose can use it.`);
      const search = dialog.getByRole('searchbox');
      await expect(search).toBeFocused();
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
      await shot(page, `lend-1-results-${scheme}-${width}`);
      const results = dialog.locator('[data-lend-results]');
      const height = (await results.boundingBox())!.height;
      await search.fill('nobody at all');
      await expect(count).toHaveText('No agents match.');
      expect((await results.boundingBox())!.height).toBe(height);
      await shot(page, `lend-2-no-match-${scheme}-${width}`);
      await search.fill('nexus lead');
      await fits();
      await dialog.getByRole('button', { name: 'Choose Nexus Lead', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(tab.locator('void-state')).toHaveText('In use by Nexus Lead');
      await expect(choose).toHaveCount(0);
      await bottom();
      await fits();
      await shot(page, `lend-3-in-use-${scheme}-${width}`);
      await tab.getByRole('button', { name: `Disconnect ${title}` }).click();
      await expect(tab.locator('void-state')).toHaveText('Ready');

      // A port without an ID of its own has the same, here for a time.
      await serial.getByRole('button', { name: 'Choose agent for USB Serial (ttyUSB1)' }).click();
      await expect(count).toContainText('of 1,200 agents');
      await dialog.getByRole('combobox', { name: 'How long' }).selectOption('4 hours');
      await shot(page, `lend-4-time-${scheme}-${width}`);
      await dialog.getByRole('button', { name: 'Choose Adjutant Dev', exact: true }).click();
      await expect(serial.locator('[data-device-bridge-use]')).toHaveText(/^In use by Adjutant Dev until 3:3\d\sPM$/u);
      await choose.click();
      await dialog.getByRole('combobox', { name: 'How long' }).selectOption('1 hour');
      await dialog.getByRole('button', { name: 'Choose Adjutant Dev', exact: true }).click();
      await expect(tab.locator('void-state')).toHaveText(/^In use by Adjutant Dev until 12:3\d\sPM$/u);
      await bottom();
      await fits();
      await shot(page, `lend-5-in-use-until-${scheme}-${width}`);
      await serial.getByRole('button', { name: 'Disconnect USB Serial (ttyUSB1)' }).click();
      await expect(serial.locator('[data-device-bridge-use]')).toHaveText('Ready');

      const vm = (name: string) => `vm-${AGENTS.findIndex((a) => a.Name === name)}`;
      expect(await leaseCalls(page)).toEqual([
        { cmd: 'lend_device', deviceId: 'rdev_tab_1', vmId: vm('Nexus Lead'), untilRevoked: true },
        { cmd: 'take_back_device', deviceId: 'rdev_tab_1' },
        { cmd: 'lend_device', deviceId: 'rdev_session:k3', vmId: vm('Adjutant Dev'), seconds: 14400 },
        { cmd: 'lend_device', deviceId: 'rdev_tab_1', vmId: vm('Adjutant Dev'), seconds: 3600 },
        { cmd: 'take_back_device', deviceId: 'rdev_session:k3' },
      ]);
      // Nothing that lasts.
      expect(await grantCalls(page)).toEqual([]);
    });
  }
});
