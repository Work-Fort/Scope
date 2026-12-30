// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > General in the desktop shell, with the app's commands and the fort's
 * Hive and Nexus mocked: each shared phone has its own row, says who has it,
 * and can be lent, extended and taken back. Under it are the agents and teams
 * that may always use it.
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

const TEAMS = ['Scope', 'Nexus', 'Flow', 'Hive', 'Sharkfin', 'Combine', 'Pylon', 'Adjutant', 'Voidable', 'Allot'];
const ROLES = ['Lead', 'Dev', 'Reviewer', 'Tester', 'Docs', 'Release'];
/** 1,200 agents; every seventh is asleep. */
const AGENTS = Array.from({ length: 1200 }, (_, i) => {
  const round = Math.floor(i / 60);
  return {
    ID: `agent-${i}`,
    Name: `${TEAMS[i % 10]} ${ROLES[Math.floor(i / 10) % 6]}${round ? ` ${round + 1}` : ''}`,
    TeamID: `team-${i % 10}`,
    NexusVMID: `vm-${i}`,
  };
});
const VMS = AGENTS.map((a, i) => ({ id: a.NexusVMID, state: i % 7 === 3 ? 'stopped' : 'running', ip: '10.0.0.2' }));
const DIRECTORY = {
  etag: '1',
  teams: TEAMS.map((name, i) => ({ id: `team-${i}`, slug: name.toLowerCase(), display_name: `${name} team` })),
};
const startedAgo = (now: number, minutes: number) => new Date(now - minutes * 60_000).toISOString();

/** Plays the desktop app: lease commands change the status and announce it, as Nexus does over the tunnel. */
function mockDeviceBridge({ status, mayWake }: { status: typeof STATUS; mayWake: boolean }): void {
  const w = window as any;
  const { fetch } = window;
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  (status.devices[0] as any).lease.expires_at = inHours(1);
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
    if (path.endsWith('/hive/v1/authz/check')) return Response.json({ allowed: mayWake, reason: 'policy' });
    if (/\/hive\/v1\/me\/devices\/adb\/[^/]+\/grants$/.test(path)) {
      const grants = method === 'DELETE' ? [] : JSON.parse(String(init!.body)).grants;
      w.__grantCalls.push({ method, path, grants });
      return method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ kind: 'adb', serial: 'A', grants });
    }
    if (path.endsWith('/hive/v1/agents/agent-360/wake')) {
      w.__leaseCalls.push({ cmd: 'wake', path });
      return Response.json({ status: 'waking', nexus_vm_id: 'vm-new' }, { status: 202 });
    }
    return fetch(input, init);
  };
  const lease = (cmd: string, run: (args: any) => unknown) => (args: any) => {
    w.__leaseCalls.push({ cmd, ...args });
    return run(args);
  };
  Object.assign(w.__host.commands, {
    get_device_bridge_status: () => status,
    lend_device: lease('lend_device', (args) => change(args.deviceId, () => ({
      lease_id: 'l2', lessee: 'hive', lent_by: 'kazw', ...(args.untilRevoked ? { until_revoked: true } : { expires_at: inHours(args.seconds / 3600) }),
      ...(args.vmId ? { vm_id: args.vmId } : { job_id: args.jobId }),
    }))),
    extend_device_loan: lease('extend_device_loan', (args) => change(args.deviceId, (old) => ({ ...old, expires_at: inHours(2) }))),
    lend_device_locally: lease('lend_device_locally', () => null),
    take_back_device: lease('take_back_device', (args) => change(args.deviceId, () => null)),
  });
}

async function openSettings(page: Page, scheme: 'light' | 'dark', mayWake = true): Promise<void> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  const json: Record<string, (now: number) => unknown> = {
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
    '/hive/v1/me/devices/serial/10c4%3Aea60%3AAB12/grants': () => ({ owner: 'kazw', kind: 'serial', serial: '10c4:ea60:AB12' }),
    '/nexus/v1/vms': () => VMS,
    '/nexus/v1/vms/vm-new': () => ({ id: 'vm-new', state: 'running', ip: '10.0.0.3' }),
    '/nexus/v1/jobs': (now) => ({
      jobs: ['Android smoke test', 'App walkthrough'].map((_, i) => ({
        id: `flow-wi_7ca92196-${i + 1}`, owner: 'service-flow', state: 'running', started_at: startedAgo(now, (i + 1) * 4),
      })),
    }),
  };
  await page.route(
    (url) => url.pathname.replace('/forts/default/api', '') in json && url.pathname.startsWith('/forts/default/api/'),
    (route) => route.fulfill({ json: json[new URL(route.request().url()).pathname.replace('/forts/default/api', '')]!(Date.now()) }),
  );
  await page.addInitScript(mockDeviceBridge, { status: STATUS, mayWake });
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByText('Settings…').click();
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  // Let the dialog's opening animation finish.
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${dir}/${name}.png` });
}

const row = (page: Page, id: string) => page.locator(`[data-device-bridge-device="usb:${id}"]`);
const loan = (page: Page, id: string) => row(page, id).locator('[data-device-bridge-loan]');
/** By class: the dialog role sits in the element's shadow root, without its content. */
const lendDialog = (page: Page, title: string) =>
  page.locator('.lend-dialog').filter({ has: page.locator('void-dialog-title', { hasText: title }) });
const leaseCalls = (page: Page) => page.evaluate(() => (window as any).__leaseCalls);

test.use({ viewport: { width: 1000, height: 800 } });

for (const scheme of ['light', 'dark'] as const) {
  test(`lends a phone to a sleeping agent, extends the loan and takes it back (${scheme})`, async ({ page }) => {
    await openSettings(page, scheme);
    await row(page, 'C').scrollIntoViewIfNeeded();
    // Hive's name for the VM's agent, not the VM's owner.
    await expect(loan(page, 'A')).toHaveText(/^Lent to Scope Lead until /);
    await expect(loan(page, 'B')).toHaveText('Not lent to anyone');
    await expect(row(page, 'C').locator('[data-device-bridge-error="usb:C"]')).toHaveText(BUSY);
    await expect(row(page, 'B').locator('[data-device-bridge-error]')).toHaveCount(0);
    await shot(page, `lend-1-settings-${scheme}`);

    await row(page, 'B').getByRole('button', { name: 'Lend Pixel 8 to…' }).click();
    const dialog = lendDialog(page, 'Lend Pixel 8');
    await expect(dialog.locator('[data-lend-count]')).toHaveText('Showing 5 of 1,200 agents. Search to find the others.');
    await expect(dialog.getByRole('radio', { name: 'This session' })).toBeChecked();
    await dialog.getByRole('radio', { name: '1 day' }).click();
    await dialog.getByRole('searchbox').fill('scope lead 7');
    await expect(dialog.locator('void-radio').first()).toContainText('Scope Lead 7Scope team. Asleep; lending wakes it.');
    await dialog.locator('void-radio').first().click();
    await shot(page, `lend-2-agent-${scheme}`);
    await dialog.getByRole('button', { name: 'Lend to Scope Lead 7' }).click();
    await expect(dialog).toHaveCount(0);
    // The Settings dialog stays open behind it.
    await expect(loan(page, 'B')).toHaveText(/^Lent to Scope Lead 7 until /);

    await row(page, 'B').getByRole('button', { name: 'Extend the loan of Pixel 8' }).click();
    const extend = lendDialog(page, 'Extend Pixel 8');
    await expect(extend).toContainText('Scope Lead 7 has it until');
    await extend.getByRole('radio', { name: '1 day' }).click();
    await shot(page, `lend-4-extend-${scheme}`);
    await extend.getByRole('button', { name: 'Extend', exact: true }).click();
    await expect(extend).toHaveCount(0);

    await row(page, 'B').getByRole('button', { name: 'Take back Pixel 8' }).click();
    await expect(loan(page, 'B')).toHaveText('Not lent to anyone');
    expect(await leaseCalls(page)).toEqual([
      { cmd: 'wake', path: '/forts/default/api/hive/v1/agents/agent-360/wake' },
      { cmd: 'lend_device', deviceId: 'rdev_B', vmId: 'vm-new', jobId: null, seconds: 86400 },
      { cmd: 'extend_device_loan', deviceId: 'rdev_B', leaseId: 'l2', seconds: 86400 },
      { cmd: 'take_back_device', deviceId: 'rdev_B' },
    ]);
  });

  test(`lends a phone to a running job, asked from the tray (${scheme})`, async ({ page }) => {
    await openSettings(page, scheme);
    await page.keyboard.press('Escape');
    await expect(row(page, 'C')).toBeHidden();
    await page.evaluate(() => (window as any).__host.emit('workfort://device-bridge-request', { action: 'lend', local_id: 'usb:C' }));
    const dialog = lendDialog(page, 'Lend Galaxy S24');
    await dialog.getByRole('radio', { name: 'A running job' }).click();
    await expect(dialog.locator('[data-lend-count]')).toHaveText('2 running jobs');
    await dialog.locator('void-radio').first().click();
    await shot(page, `lend-3-job-${scheme}`);
    await dialog.getByRole('button', { name: 'Lend to flow-wi_7ca92196-1' }).click();
    await expect(loan(page, 'C')).toHaveText(/^Lent to /);
    expect(await leaseCalls(page)).toEqual([
      { cmd: 'lend_device', deviceId: 'rdev_C', vmId: null, jobId: 'flow-wi_7ca92196-1', untilRevoked: true },
    ]);
  });
}

test('a sleeping agent that the user may not wake can’t be picked', async ({ page }) => {
  await openSettings(page, 'dark', false);
  await row(page, 'B').getByRole('button', { name: 'Lend Pixel 8 to…' }).click();
  const dialog = lendDialog(page, 'Lend Pixel 8');
  await dialog.getByRole('searchbox').fill('hive lead');
  const asleep = dialog.locator('[data-lend-target="agent-3"]');
  await expect(asleep).toContainText('Hive team. Asleep, and you may not wake it.');
  await expect(asleep).toHaveAttribute('aria-disabled', 'true');
  await expect(dialog.locator('void-radio').first()).toHaveAttribute('value', 'agent-3');
  await shot(page, 'lend-5-asleep-dark');
});

// The app's default and smallest window heights.
for (const height of [768, 600]) {
  test.describe(`window ${height}px high`, () => {
    test.use({ viewport: { width: 1024, height } });
    test('every duration shows in Settings and, without scrolling, in the Lend dialog', async ({ page }) => {
      await openSettings(page, 'dark');
      const setting = page.locator('[data-device-bridge-duration]');
      await setting.scrollIntoViewIfNeeded();
      await expect(setting.getByRole('radio')).toHaveText(['This session', '30 min', '1 hour', '4 hours', '1 day', 'Until I revoke it']);
      await expect(setting.getByRole('radio', { name: 'This session' })).toBeChecked();
      await setting.getByRole('radio', { name: '4 hours' }).click();
      await expect(setting.getByRole('radio', { name: '4 hours' })).toBeChecked();
      await shot(page, `lend-8-settings-${height}-dark`);

      await row(page, 'B').getByRole('button', { name: 'Lend Pixel 8 to…' }).click();
      const dialog = lendDialog(page, 'Lend Pixel 8');
      await expect(dialog.locator('void-radio')).toHaveCount(5);
      const duration = dialog.locator('void-segmented-control', { hasText: 'Custom' });
      await shot(page, `lend-9-dialog-${height}-dark`);
      await expect(duration).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByText(/^Until .* You can take it back/)).toBeInViewport({ ratio: 1 });
      await expect(duration.getByRole('radio', { name: '4 hours' })).toBeChecked();
    });
  });
}

test.describe('serial ports', () => {
  test.use({ viewport: { width: 1000, height: 1100 } });
  for (const scheme of ['light', 'dark'] as const) {
    test(`shows serial ports under the phones, and lends one for a custom time (${scheme})`, async ({ page }) => {
      await openSettings(page, scheme);
      const ports = page.locator('[data-device-bridge-device^="serial:"]');
      await expect(page.getByRole('heading', { name: 'Serial ports' })).toBeVisible();
      await expect(ports).toHaveCount(2);
      await expect(ports.last()).toContainText('No unique hardware ID. Access lasts for this session only.');
      await expect(ports.last()).toContainText(PORT_BUSY);
      await expect(page.locator('[data-device-access="serial:session:k3"]')).toHaveCount(0);
      await expect(access(page, '10c4:ea60:AB12', 'serial')).toContainText('None. Only you can use this serial port, or lend it.');
      await ports.last().scrollIntoViewIfNeeded();
      await shot(page, `serial-1-settings-${scheme}`);
      await ports.first().getByRole('button', { name: /^Lend / }).click();
      const dialog = lendDialog(page, 'Lend CP2102');
      await dialog.locator('void-radio').first().click();
      await dialog.getByRole('radio', { name: 'Custom' }).click();
      await expect(dialog.locator('[data-lend-custom]')).toBeInViewport({ ratio: 1 });
      await shot(page, `serial-2-custom-${scheme}`);
      await dialog.getByRole('button', { name: /^Lend to / }).click();
      await expect(dialog).toHaveCount(0);
      expect(await leaseCalls(page)).toEqual([
        expect.objectContaining({ cmd: 'lend_device', deviceId: 'rdev_10c4:ea60:AB12', seconds: 7 * 86400 }),
      ]);
      // One of each, without anything wrong.
      await page.evaluate((status) => (window as any).__host.emit('workfort://device-bridge-status', status), {
        ...STATUS, devices: [STATUS.devices[1], STATUS.devices[3]],
      });
      await expect(page.locator('[data-device-bridge-device]')).toHaveCount(2);
      await ports.last().scrollIntoViewIfNeeded();
      await shot(page, `serial-3-both-${scheme}`);
    });
  }
});

test('lends a phone to local containers', async ({ page }) => {
  await openSettings(page, 'dark');
  await page.evaluate((status) => (window as any).__host.emit('workfort://device-bridge-status', status), {
    ...STATUS, connection: 'no_nexus', local_listen: '172.17.0.1:15555', devices: [phone('B', 'Pixel 8', { device_id: null })],
  });
  await row(page, 'B').getByRole('button', { name: 'Lend Pixel 8 to…' }).click();
  const dialog = lendDialog(page, 'Lend Pixel 8');
  await expect(dialog.getByRole('radio', { name: 'Local containers' })).toBeChecked();
  await expect(dialog.getByRole('searchbox')).toHaveCount(0);
  await dialog.getByRole('radio', { name: '1 hour' }).click();
  await shot(page, 'local-1-dark');
  await dialog.getByRole('button', { name: 'Lend', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await leaseCalls(page)).toEqual([{ cmd: 'lend_device_locally', localId: 'usb:B', seconds: 3600 }]);
});

test.describe('narrow window', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('the rows and the dialog fit', async ({ page }) => {
    await openSettings(page, 'dark');
    await row(page, 'C').scrollIntoViewIfNeeded();
    await shot(page, 'lend-6-settings-narrow-dark');
    await row(page, 'B').getByRole('button', { name: 'Lend Pixel 8 to…' }).click();
    const dialog = lendDialog(page, 'Lend Pixel 8');
    await expect(dialog.locator('void-radio')).toHaveCount(5);
    await shot(page, 'lend-7-dialog-narrow-dark');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});

const access = (page: Page, id: string, bus = 'usb') => page.locator(`[data-device-access="${bus}:${id}"]`);
const grantCalls = (page: Page) => page.evaluate(() => (window as any).__grantCalls);
async function openAccess(page: Page, id: string, label: string) {
  await access(page, id).getByRole('button', { name: new RegExp(`access to ${label}`) }).click();
  return lendDialog(page, `Who can use ${label}`);
}

for (const scheme of ['light', 'dark'] as const) {
  test(`says who may always use a phone, and changes it (${scheme})`, async ({ page }) => {
    await openSettings(page, scheme);
    // Not mocked for the third phone: its failure leaves the others and its own Lend button alone.
    await expect(access(page, 'C')).toContainText('Could not load them.');
    await expect(row(page, 'C').getByRole('button', { name: 'Lend Galaxy S24 to…' })).toBeVisible();
    await expect(access(page, 'A')).toContainText('Scope Lead, Nexus Lead 2, agent-gone and 2 more');
    await expect(access(page, 'B')).toContainText('None. Only you can use this phone, or lend it.');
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
    await expect(access(page, 'A')).toContainText('None. Only you can use this phone, or lend it.');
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
    const dialog = await openAccess(page, 'A', 'Pixel 5');
    await expect(dialog.locator('[data-access-count]')).toContainText('Showing 5 of 1,200 agents.');
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeInViewport({ ratio: 1 });
    await shot(page, 'access-7-dialog-narrow-dark');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});
