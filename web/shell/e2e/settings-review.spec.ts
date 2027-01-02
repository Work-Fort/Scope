// SPDX-License-Identifier: Apache-2.0
/**
 * Settings in the desktop app with several forts, a shared phone and a Local
 * WorkFort: every button with a word has a border and the normal height, no line
 * has more than four controls, the groups are as wide as the line under the tabs,
 * and the scroll bar is thin and beside them.
 *
 * `SETTINGS_REVIEW_SHOTS=<dir>` saves each tab at 1440x900 in both colour schemes, and General on a phone.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { stackUpdates } from '../src/lib/local-stack.fixture';
import { saveSettings } from './settings';

const SHOTS = process.env.SETTINGS_REVIEW_SHOTS;
const TABS = ['general', 'sharing', 'forts', 'notifications', 'theme', 'access', 'local', 'about'];
const OTHERS = [
  { name: 'production', label: 'Production', local: false, pylon: 'https://production.example', signed_in: true, direct: true },
  { name: 'staging', label: 'Staging', local: false, pylon: 'https://staging.example', signed_in: true, direct: true },
  { name: 'local', label: 'Local WorkFort', local: true, pylon: 'http://127.0.0.1:17000', signed_in: true, direct: true },
];
const BRIDGE = {
  enabled: true,
  phones_enabled: true,
  serial_enabled: true,
  browsers_enabled: true,
  connection: 'connected',
  error: null,
  local_listen: null,
  devices: [
    {
      local_id: 'usb:A', kind: 'adb', serial: 'A', label: 'Pixel 5', enabled: true, device_id: 'rdev_A', streaming: false, last_error: null, busy: false,
      lease: { lease_id: 'l1', lessee: 'hive', vm_id: 'vm-0', lent_by: 'kazw', expires_at: '2099-01-01T00:00:00Z' },
    },
    { local_id: 'serial:S', kind: 'serial', serial: 'S', label: 'CP2102 (ttyUSB0)', enabled: true, device_id: 'rdev_S', streaming: false, last_error: null, busy: false },
    { local_id: 'browser:bgr_1', kind: 'browser', serial: 'bgr_1', label: 'Browser 1', enabled: true, device_id: 'rdev_B', streaming: false, last_error: null, busy: false },
  ],
};
const POLICY = { capabilities: ['workfort.policy.v1'], capability_base_paths: { 'workfort.policy.v1': '/v1/policy' } };
const SOUNDS = { notification_path: '/n', notification_sounds: { default: '/ui/sounds/chime.wav' } };
const HOUR = 3_600;
const DAY = 24 * HOUR;
type Renewal = Record<string, unknown> & { ends?: number };
/** What the app says about two Forts. `ends` is in seconds from now. */
const renewals = (home: Renewal = {}, staging: Renewal = {}): Renewal[] => [
  { fort: 'https://home.example', name: 'Home', issuer: 'home-ca', imported: false, state: '', ends: 2 * DAY + HOUR, ...home },
  { fort: 'https://staging.example', name: 'Staging', issuer: 'staging-ca', imported: false, state: '', ends: 40 * DAY + HOUR, ...staging },
];
/** Apps with and without a sound of their own, and services that share their permissions. */
const APPS = [
  { name: 'hive', label: 'Hive', route: '/hive', connected: true, ui: true, version: '0.148.0', display: 'nav', ...POLICY },
  { name: 'flow', label: 'Flow', route: '/flow', connected: true, ui: true, version: '0.59.0', display: 'nav', notification_path: '/n', ...POLICY },
  { name: 'combine', label: 'Combine', route: '/combine', connected: true, ui: true, version: '0.22.0', display: 'nav', ...SOUNDS, ...POLICY },
];
const FORT_API: Record<string, unknown> = {
  '/hive/v1/agents': [
    { ID: 'agent-0', Name: 'Scope Lead', TeamID: 'team-0', NexusVMID: 'vm-0' },
    { ID: 'agent-1', Name: 'Scope Dev', TeamID: 'team-0', NexusVMID: 'vm-1' },
  ],
  '/hive/v1/directory/teams': { etag: '1', teams: [{ id: 'team-0', slug: 'nexus', display_name: 'Nexus team' }] },
  '/hive/v1/me/devices/adb/A/grants': {
    owner: 'kazw', kind: 'adb', serial: 'A',
    grants: [
      { kind: 'agent', id: 'agent-0', created_by: 'kazw' },
      { kind: 'agent', id: 'agent-1', created_by: 'kazw' },
      { kind: 'team', id: 'team-0', created_by: 'kazw' },
    ],
  },
  '/hive/v1/me/devices/serial/S/grants': { owner: 'kazw', kind: 'serial', serial: 'S', grants: [{ kind: 'agent', id: 'agent-1', created_by: 'kazw' }] },
  '/hive/v1/me/devices/browser/bgr_1/grants': { owner: 'kazw', kind: 'browser', serial: 'bgr_1' },
};

// Headless Chromium hides scrollbars, and with them the space they take from the groups.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const dialog = (page: Page) => page.locator('void-dialog.settings');

async function openSettings(page: Page, scheme: 'dark' | 'light', down = ''): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'desktop');
  h.fort = { name: FORT, label: 'Home', local: false, pylon: 'https://home.example', signed_in: true };
  h.otherForts = OTHERS;
  const entries = h.serviceEntries.bind(h);
  h.serviceEntries = () => [...entries().map((s) => ({ ...(s as object), ...SOUNDS })), ...APPS];
  await h.install();
  await page.route(
    (url) => url.pathname.replace('/forts/default/api', '') in FORT_API && url.pathname.startsWith('/forts/default/api/'),
    (route) => route.fulfill({ json: FORT_API[new URL(route.request().url()).pathname.replace('/forts/default/api', '')] }),
  );
  await page.addInitScript(
    ([updates, bridge, unreachable, listed]) => {
      const w = window as any;
      w.__listed = listed;
      w.__renewals = () => w.__listed.map(({ ends, ...r }: any) => ({ ...r, ...(ends !== undefined && { not_after: Math.floor(Date.now() / 1000) + ends }) }));
      w.__WORKFORT_HOST__.capabilities.push('switch_fort', 'add_fort', 'rename_fort', 'remove_fort', 'check_fort', 'new_browser_open', 'certificate_renewal_import');
      Object.assign(w.__host.commands, {
        switch_fort: () => null,
        check_fort: ({ fort }: { fort: string }) => ({ reachable: fort !== unreachable }),
        get_local_stack_updates: () => updates,
        get_device_bridge_status: () => bridge,
        certificate_renewal_pins: () => w.__renewals(),
        certificate_renewal_discover: () => w.__renewals(),
        desktop_prefs_get: () => ({ close_to_tray: true, tray: true, background: false }),
      });
    },
    [stackUpdates({}), BRIDGE, down, renewals()] as const,
  );
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  // The shell asks for the Local WorkFort a few seconds after start.
  await page.clock.fastForward(9000);
  // The notice of the updates would cover a part of the pictures.
  await page.locator('void-toast').filter({ hasText: 'Local WorkFort' }).getByRole('button', { name: /close|dismiss/i }).click();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await expect(dialog(page).locator('void-tabs-trigger')).toHaveCount(TABS.length);
}

async function show(page: Page, value: string): Promise<void> {
  await dialog(page).locator(`void-tabs-trigger[value="${value}"]`).click();
  await expect(dialog(page).locator(`void-tabs-content[value="${value}"]`)).toBeVisible();
  if (value === 'general') await expect(page.locator('[data-tray-settings]')).toBeVisible();
  if (value === 'sharing') {
    // A narrow window begins with the kinds.
    const phone = page.viewportSize()!.width > 560
      ? page.locator('[data-device="usb:A"] [data-device-who]')
      : page.locator('[data-sharing-kind="adb"]');
    await expect(phone).toContainText(page.viewportSize()!.width > 560 ? 'Scope Lead, +2' : '1 in use');
  }
  if (value === 'forts') await expect(page.locator('.fort-settings [data-fort-state]').first()).toContainText('Connected');
}

/** Buttons with a word but no border or fill, or lower than the normal height, and lines with more than four controls. */
const faults = (page: Page) =>
  dialog(page).locator('void-tabs-content[active]').evaluate((panel) => {
    const seen = (el: Element) => el.getClientRects().length > 0;
    const words = [...panel.querySelectorAll('void-button')].filter((b) => seen(b) && b.textContent!.trim());
    const small = words
      .filter((b) => ((b as HTMLElement & { size?: string }).size ?? 'md') !== 'md')
      .map((b) => b.textContent!.trim());
    const bare = words
      .filter((b) => !['outline', 'filled'].includes((b as HTMLElement & { variant: string }).variant))
      .map((b) => b.textContent!.trim());
    const crowded = [...panel.querySelectorAll('void-row, .settings-actions')]
      .filter((line) => seen(line))
      .map((line) => ({
        text: line.textContent!.trim().slice(0, 40),
        controls: line.querySelectorAll(
          'void-button, void-switch, void-segmented-control, void-select, void-slider, void-number-input, void-input, a',
        ).length,
      }))
      .filter((line) => line.controls > 4);
    return { bare, small, crowded };
  });

test('every tab has bordered buttons and at most four controls on a line', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSettings(page, 'dark', 'staging');
  for (const value of TABS) {
    await show(page, value);
    expect(await faults(page), value).toEqual({ bare: [], small: [], crowded: [] });
  }
  await show(page, 'forts');
  const staging = dialog(page).locator('[data-fort="staging"]');
  await expect(staging.locator('void-button', { hasText: 'Try again' })).toHaveJSProperty('variant', 'outline');
});

/** How far the groups' sides are from those of the line under the tabs, and how much space is between them and the scroll bar. */
const sides = (page: Page) =>
  dialog(page).evaluate((root) => {
    const strip = root.querySelector('void-tabs-list')!.getBoundingClientRect();
    // Sharing scrolls in its lists only, and is itself as wide as the groups of the others.
    const sharing = root.querySelector('void-tabs-content[active] > .sharing')?.getBoundingClientRect();
    if (sharing) return [{ left: Math.abs(sharing.left - strip.left), right: Math.abs(sharing.right - strip.right), room: 3 }];
    const panel = root.querySelector<HTMLElement>('void-tabs-content[active] > .settings-panel')!;
    const scrollBar = panel.getBoundingClientRect().left + panel.clientLeft + panel.clientWidth;
    return [...panel.querySelectorAll('.settings-group > void-panel')].map((group) => {
      const box = group.getBoundingClientRect();
      return { left: Math.abs(box.left - strip.left), right: Math.abs(box.right - strip.right), room: scrollBar - box.right };
    });
  });

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the groups end where the line under the tabs ends at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openSettings(page, 'dark');
    for (const value of TABS) {
      await show(page, value);
      const groups = await sides(page);
      expect(groups.length, value).toBeGreaterThan(0);
      for (const { left, right, room } of groups) {
        expect(left, `${value}: left`).toBeLessThanOrEqual(1);
        expect(right, `${value}: right`).toBeLessThanOrEqual(1);
        expect(room, `${value}: space before the scroll bar`).toBeGreaterThanOrEqual(3);
      }
    }
  });
}

test('General has no devices, and a long tab scrolls beside a thin scroll bar', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSettings(page, 'dark');
  await show(page, 'general');
  await expect(dialog(page).locator('void-tabs-content[active] [data-device]')).toHaveCount(0);
  await show(page, 'theme');
  const bar = await dialog(page).locator('void-tabs-content[active] > .settings-panel').evaluate((panel) => {
    const part = (name: string) => getComputedStyle(panel, `::-webkit-scrollbar-${name}`);
    return {
      scrolls: panel.scrollHeight > panel.clientHeight,
      width: (panel as HTMLElement).offsetWidth - panel.clientWidth,
      // Either of these other than `auto` brings Chromium's arrows back.
      standard: [getComputedStyle(panel).scrollbarWidth, getComputedStyle(panel).scrollbarColor],
      track: part('track').backgroundColor,
    };
  });
  expect(bar.scrolls).toBe(true);
  expect(bar.width).toBeLessThanOrEqual(12);
  // Not every browser tells how the parts of a scroll bar look.
  if (browserName === 'chromium') expect(bar).toMatchObject({ width: 8, standard: ['auto', 'auto'], track: 'rgba(0, 0, 0, 0)' });
});

/** The app's list changes, as after a renewal. */
async function listed(page: Page, list: Renewal[]): Promise<void> {
  await page.evaluate((next) => {
    (window as any).__listed = next;
    window.dispatchEvent(new CustomEvent('workfort:certificate-renewal'));
  }, list);
}
const renewalGroup = (page: Page) => dialog(page).locator('[data-group="certificate-renewal"]');
const openRenewalMenu = (page: Page) => renewalGroup(page).getByRole('button', { name: 'More actions for Certificate renewal' }).click();

test('the Forts tab renews the certificates of any Fort, and imports pins from its menu', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSettings(page, 'dark');
  await show(page, 'forts');
  const group = renewalGroup(page);
  const rows = group.locator('[data-renewal-fort]');
  await expect(group.getByRole('heading', { name: 'Certificate renewal' })).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Home');
  await expect(rows.first()).toContainText('Expires in 2 days');
  await expect(rows.last()).toContainText('Expires in 40 days');
  const color = (i: number) => rows.nth(i).locator('[data-renewal-expiry]').evaluate((e) => getComputedStyle(e).color);
  expect(await color(0)).not.toBe(await color(1));
  const calls = (cmd: string) => page.evaluate((c) => (window as any).__host.calls.filter((x: any) => x.cmd === c), cmd);
  // Staging isn't the Fort that is open.
  await rows.last().getByRole('button', { name: 'Renew CA certificates' }).click();
  await expect.poll(() => calls('certificate_renewal_open')).toEqual([{ cmd: 'certificate_renewal_open', args: { fort: 'https://staging.example' } }]);

  await listed(page, renewals({}, { state: 'installing' }));
  await expect(rows.last()).toContainText('Installing new certificates…');
  await expect(rows.last().locator('void-button')).toHaveJSProperty('disabled', true);
  // The bar is as wide as the text, not as the row.
  const [barWidth, textWidth] = await rows.last().evaluate((row) => {
    const text = document.createRange(); // the words, not their box
    text.selectNodeContents(row.querySelector('[data-renewal-note]')!);
    return [row.querySelector('void-progress')!.getBoundingClientRect().width, text.getBoundingClientRect().width];
  });
  expect(barWidth).toBeGreaterThan(100);
  expect(Math.abs(barWidth - textWidth)).toBeLessThan(2);

  await page.evaluate(() => {
    const w = window as any;
    w.__host.commands.certificate_renewal_import = () => {
      w.__listed = [{ ...w.__listed[0], issuer: 'test-ca', imported: true }];
      return w.__renewals();
    };
  });
  await openRenewalMenu(page);
  await group.locator('[data-action="import-renewal-pins"]').click();
  await expect(rows).toHaveCount(1);
  await expect(page.locator('void-toast').filter({ hasText: 'Imported renewal pins: test-ca' })).toBeVisible();

  await page.evaluate(() => {
    (window as any).__host.commands.certificate_renewal_import = () => {
      throw "The file wasn't imported: it isn't valid JSON. Your existing pins are still in use.";
    };
  });
  await openRenewalMenu(page);
  await group.locator('[data-action="import-renewal-pins"]').click();
  await expect(page.locator('void-toast').filter({ hasText: "it isn't valid JSON. Your existing pins are still in use." })).toBeVisible();

  // The import stays within reach.
  await listed(page, []);
  await expect(rows).toHaveCount(0);
  await expect(group.locator('void-panel')).toHaveCount(0);
  await openRenewalMenu(page);
  await expect(group.locator('[data-action="import-renewal-pins"]')).toBeVisible();
});

for (const scheme of ['dark', 'light'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    test.skip(!SHOTS, 'SETTINGS_REVIEW_SHOTS not set');
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSettings(page, scheme);
    for (const value of TABS) {
      await show(page, value);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${SHOTS}/settings-${value}-1440-${scheme}.png` });
    }
    await show(page, 'forts');
    for (const [name, list] of Object.entries({
      'two-forts': renewals(),
      installing: renewals({ state: 'installing' }),
      late: renewals({ state: 'installing', installing_since: 1 }),
      failed: renewals({ state: 'stopped' }),
      lost: renewals({ state: 'lost' }),
      done: renewals({ ends: 14 * DAY }),
      expired: renewals({ ends: -HOUR }),
      menu: renewals(),
    })) {
      await listed(page, list);
      await renewalGroup(page).locator('[data-renewal-fort]').last().scrollIntoViewIfNeeded();
      if (name === 'menu') await openRenewalMenu(page);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${SHOTS}/settings-certificate-renewal-${name}-1440-${scheme}.png` });
    }
  });
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  for (const scheme of ['dark', 'light'] as const) {
    test(`screenshots of a certificate renewal (${scheme})`, async ({ page }) => {
      test.skip(!SHOTS, 'SETTINGS_REVIEW_SHOTS not set');
      await openSettings(page, scheme);
      await show(page, 'forts');
      for (const [name, state] of Object.entries({ installing: 'installing', failed: 'stopped' })) {
        await listed(page, renewals({ state }));
        await renewalGroup(page).locator('[data-renewal-fort]').last().scrollIntoViewIfNeeded();
        await page.waitForTimeout(400);
        await page.screenshot({ path: `${SHOTS}/settings-certificate-renewal-${name}-390-${scheme}.png` });
      }
    });
  }

  test('screenshot of General', async ({ page }) => {
    test.skip(!SHOTS, 'SETTINGS_REVIEW_SHOTS not set');
    await openSettings(page, 'dark');
    await show(page, 'general');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/settings-general-390-dark.png` });
  });
});
