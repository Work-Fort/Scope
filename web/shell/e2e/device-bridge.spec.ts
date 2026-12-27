// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > General in the desktop shell, with the Tauri IPC and the fort's
 * Hive and Nexus mocked: each shared phone has its own row, says who has it,
 * and can be lent, extended and taken back.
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

const STATUS = {
  enabled: true,
  connection: 'connected',
  error: null,
  local_listen: null,
  devices: [
    phone('A', 'Pixel 5', { lease: { lease_id: 'l1', lessee: 'hive', vm_id: 'vm-0', lent_by: 'kazw' } }),
    phone('B', 'Pixel 8'),
    phone('C', 'Galaxy S24', { last_error: BUSY, busy: true }),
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
  const invoke = w.__TAURI_INTERNALS__.invoke;
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  (status.devices[0] as any).lease.expires_at = inHours(1);
  w.__leaseCalls = [];
  const change = (deviceId: string, lease: (old: any) => unknown) => {
    const devices = status.devices.map((d: any) => (d.device_id === deviceId ? { ...d, lease: lease(d.lease) } : d));
    status = { ...status, devices };
    w.__tauriEmit('workfort://device-bridge-status', status);
    return null;
  };
  w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
    if (/^(lend_device|extend_device_loan|take_back_device)$/.test(cmd)) w.__leaseCalls.push({ cmd, ...args });
    switch (cmd) {
      case 'get_device_bridge_status':
        return status;
      // Requests with a body go through Rust.
      case 'proxy_http':
        if (args.path.endsWith('/hive/v1/authz/check')) {
          return { status: 200, content_type: 'application/json', body: JSON.stringify({ allowed: mayWake, reason: 'policy' }) };
        }
        if (args.path.endsWith('/hive/v1/agents/agent-360/wake')) {
          w.__leaseCalls.push({ cmd: 'wake', path: args.path });
          return { status: 202, content_type: 'application/json', body: JSON.stringify({ status: 'waking', nexus_vm_id: 'vm-new' }) };
        }
        return invoke(cmd, args);
      case 'lend_device':
        return change(args.deviceId, () => ({
          lease_id: 'l2', lessee: 'hive', lent_by: 'kazw', expires_at: inHours(args.seconds / 3600),
          ...(args.vmId ? { vm_id: args.vmId } : { job_id: args.jobId }),
        }));
      case 'extend_device_loan':
        return change(args.deviceId, (old) => ({ ...old, expires_at: inHours(2) }));
      case 'take_back_device':
        return change(args.deviceId, () => null);
      default:
        return invoke(cmd, args);
    }
  };
}

async function openSettings(page: Page, scheme: 'light' | 'dark', mayWake = true): Promise<void> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'tauri');
  await h.install();
  const json: Record<string, (now: number) => unknown> = {
    '/hive/v1/agents': () => AGENTS,
    '/hive/v1/directory/teams': () => DIRECTORY,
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
    await expect(dialog.getByRole('radio', { name: '1 day' })).toBeChecked();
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
    await page.evaluate(() => (window as any).__tauriEmit('workfort://device-bridge-request', { action: 'lend', local_id: 'usb:C' }));
    const dialog = lendDialog(page, 'Lend Galaxy S24');
    await dialog.getByRole('radio', { name: 'A running job' }).click();
    await expect(dialog.locator('[data-lend-count]')).toHaveText('2 running jobs');
    await dialog.locator('void-radio').first().click();
    await shot(page, `lend-3-job-${scheme}`);
    await dialog.getByRole('button', { name: 'Lend to flow-wi_7ca92196-1' }).click();
    await expect(loan(page, 'C')).toHaveText(/^Lent to /);
    expect(await leaseCalls(page)).toEqual([
      { cmd: 'lend_device', deviceId: 'rdev_C', vmId: null, jobId: 'flow-wi_7ca92196-1', seconds: 86400 },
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

// The app's default and smallest window heights (`tauri.conf.json`).
for (const height of [768, 600]) {
  test.describe(`window ${height}px high`, () => {
    test.use({ viewport: { width: 1024, height } });
    test('every duration shows in Settings and, without scrolling, in the Lend dialog', async ({ page }) => {
      await openSettings(page, 'dark');
      const setting = page.locator('[data-device-bridge-duration]');
      await setting.scrollIntoViewIfNeeded();
      await expect(setting.getByRole('radio')).toHaveText(['30 min', '1 hour', '4 hours', '1 day', '7 days']);
      await expect(setting.getByRole('radio', { name: '1 day' })).toBeChecked();
      await setting.getByRole('radio', { name: '4 hours' }).click();
      await expect(setting.getByRole('radio', { name: '4 hours' })).toBeChecked();
      await shot(page, `lend-8-settings-${height}-dark`);

      await row(page, 'B').getByRole('button', { name: 'Lend Pixel 8 to…' }).click();
      const dialog = lendDialog(page, 'Lend Pixel 8');
      await expect(dialog.locator('void-radio')).toHaveCount(5);
      const duration = dialog.locator('void-segmented-control', { hasText: '7 days' });
      await shot(page, `lend-9-dialog-${height}-dark`);
      await expect(duration).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByText(/^Until /)).toBeInViewport({ ratio: 1 });
      await expect(duration.getByRole('radio', { name: '4 hours' })).toBeChecked();
    });
  });
}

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
