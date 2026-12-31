// SPDX-License-Identifier: Apache-2.0
/**
 * Settings in the desktop app with several forts, a shared phone and a Local
 * WorkFort: every button with a word has a border, and no line has more than
 * four controls.
 *
 * `SETTINGS_REVIEW_SHOTS=<dir>` saves each tab at 1440x900 in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { stackUpdates } from '../src/lib/local-stack.fixture';

const SHOTS = process.env.SETTINGS_REVIEW_SHOTS;
const TABS = ['general', 'forts', 'notifications', 'theme', 'access', 'local', 'about'];
const OTHERS = [
  { name: 'production', label: 'Production', local: false, pylon: 'https://production.example', signed_in: true, direct: true },
  { name: 'staging', label: 'Staging', local: false, pylon: 'https://staging.example', signed_in: true, direct: true },
  { name: 'local', label: 'Local WorkFort', local: true, pylon: 'http://127.0.0.1:17000', signed_in: true, direct: true },
];
const BRIDGE = {
  enabled: true,
  connection: 'connected',
  error: null,
  local_listen: null,
  devices: [
    {
      local_id: 'usb:A', kind: 'adb', serial: 'A', label: 'Pixel 5', device_id: 'rdev_A', streaming: false, last_error: null, busy: false,
      lease: { lease_id: 'l1', lessee: 'hive', vm_id: 'vm-0', lent_by: 'kazw', expires_at: '2099-01-01T00:00:00Z' },
    },
  ],
};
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
};

const dialog = (page: Page) => page.locator('void-dialog.settings');

async function openSettings(page: Page, scheme: 'dark' | 'light', down = ''): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript((theme) => localStorage.setItem('wf-theme', theme), scheme);
  const h = new ShellHarness(page, 'desktop');
  h.fort = { name: FORT, label: 'Home', local: false, pylon: 'https://home.example', signed_in: true };
  h.otherForts = OTHERS;
  await h.install();
  await page.route(
    (url) => url.pathname.replace('/forts/default/api', '') in FORT_API && url.pathname.startsWith('/forts/default/api/'),
    (route) => route.fulfill({ json: FORT_API[new URL(route.request().url()).pathname.replace('/forts/default/api', '')] }),
  );
  await page.addInitScript(
    ([updates, bridge, unreachable]) => {
      const w = window as any;
      w.__WORKFORT_HOST__.capabilities.push('switch_fort', 'add_fort', 'rename_fort', 'remove_fort', 'check_fort');
      Object.assign(w.__host.commands, {
        switch_fort: () => null,
        check_fort: ({ fort }: { fort: string }) => ({ reachable: fort !== unreachable }),
        get_local_stack_updates: () => updates,
        get_device_bridge_status: () => bridge,
        desktop_prefs_get: () => ({ close_to_tray: true, tray: true, background: false }),
      });
    },
    [stackUpdates({}), BRIDGE, down] as const,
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
  if (value === 'general') await expect(page.locator('[data-device-access-caption]')).toContainText('Nexus team');
  if (value === 'forts') await expect(page.locator('.fort-settings [data-fort-state]').first()).toContainText('Connected');
}

/** Buttons with a word but no border or fill, and lines with more than four controls. */
const faults = (page: Page) =>
  dialog(page).locator('void-tabs-content[active]').evaluate((panel) => {
    const seen = (el: Element) => el.getClientRects().length > 0;
    const bare = [...panel.querySelectorAll('void-button')]
      .filter((b) => seen(b) && b.textContent!.trim())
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
    return { bare, crowded };
  });

test('every tab has bordered buttons and at most four controls on a line', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSettings(page, 'dark', 'staging');
  for (const value of TABS) {
    await show(page, value);
    expect(await faults(page), value).toEqual({ bare: [], crowded: [] });
  }
  await show(page, 'forts');
  const staging = dialog(page).locator('[data-fort="staging"]');
  await expect(staging.locator('void-button', { hasText: 'Try again' })).toHaveJSProperty('variant', 'outline');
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
  });
}
