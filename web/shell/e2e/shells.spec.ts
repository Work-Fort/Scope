// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Sharing > Shells in the desktop shell, with the app's commands and the fort's Hive mocked:
 * the shells of this computer, and the account that agents' commands run as.
 *
 * Set `SCREENSHOT_DIR` to also save the screens, at 1440x900 and 390x844, in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const shell = (dialect: string, label: string, over: object = {}) => ({
  local_id: `shell:${dialect}`, kind: 'shell', serial: dialect, label, enabled: true, device_id: `rdev_${dialect}`,
  lease: null, streaming: false, last_error: null, busy: false, ...over,
});
type Shell = ReturnType<typeof shell>;
const off = { enabled: false, device_id: null };
const usedBy = (lessee: string) => ({ lease: { lease_id: `l-${lessee}`, lessee, until_revoked: true } });
const LINUX = [shell('posix', 'This computer', usedBy('scope-lead'))];
const WINDOWS = [
  shell('powershell', 'PowerShell', usedBy('support-helper')), shell('wsl:Ubuntu-26.04', 'Ubuntu 26.04', usedBy('web-tester')),
  shell('wsl:Debian', 'Debian'), shell('wsl:archlinux', 'Arch Linux'), shell('wsl:Fedora', 'Fedora', off), shell('wsl:openSUSE', 'openSUSE', off),
  shell('wsl:Alpine', 'Alpine', off), shell('wsl:kali-linux', 'Kali Linux', off), shell('wsl:OracleLinux', 'Oracle Linux', { problem: 'no_start' }), shell('wsl:AlmaLinux', 'AlmaLinux', off),
];
const ACCOUNT = {
  account: 'separate', default: 'separate', allowed: ['separate', 'own'], separate: 'ready', approver: 'yes',
  install_command: 'sudo workfort shell-helper install', windows: false,
};
const NOT_SET_UP = { ...ACCOUNT, account: '', default: '', allowed: ['own'], separate: 'not_set_up' };
const other = (kind: string, n: number) => Array.from({ length: n }, (_, i) => ({ ...shell(`${kind}${i}`, `${kind} ${i}`), local_id: `${kind}:${i}`, kind }));
const status = (devices: object[], account: object = {}, over: object = {}) => ({
  enabled: true, phones_enabled: true, serial_enabled: true, browsers_enabled: true, shells_enabled: true, shells: { ...ACCOUNT, ...account },
  connection: 'connected', error: null, local_listen: null, devices: [...other('adb', 10), ...other('serial', 10), ...other('browser', 15), ...devices], ...over,
});
type Status = ReturnType<typeof status>;
const agents = (...ids: string[]) => ids.map((id) => ({ kind: 'agent', id }));
const GRANTS: Record<string, object[]> = {
  posix: agents('scope-lead', 'web-tester'), powershell: agents('support-helper'), 'wsl:Ubuntu-26.04': agents('web-tester', 'a', 'b', 'c'), 'wsl:Debian': agents('web-tester'),
};

/** Plays the app: as there, the account is checked before shells go on, and another one ends their use. */
function mockApp(first: Status): void {
  const w = window as any;
  let now = first;
  const update = (next: object) => {
    now = { ...now, ...next };
    w.__host.emit('workfort://device-bridge-status', now);
    return now;
  };
  const shells = (over: object) => now.devices.map((d: any) => (d.kind === 'shell' ? { ...d, ...over } : d));
  w.__separate = (separate: string, problem?: string) => {
    const allowed = now.shells.allowed.filter((a) => a !== 'separate');
    const ready = separate === 'ready';
    return update({ shells: { ...now.shells, separate, allowed: ready ? ['separate', ...allowed] : allowed }, devices: shells({ problem, ...(ready ? {} : { lease: null }) }) });
  };
  w.__next = '';
  Object.assign(w.__host.commands, {
    get_device_bridge_status: () => now,
    check_shell_account: () => (w.__next ? w.__separate(w.__next) : now),
    set_shell_account: ({ account }: any) => {
      if (!now.shells.allowed.includes(account)) throw new Error('not allowed');
      return update({ shells: { ...now.shells, account }, devices: shells({ lease: null }) });
    },
    set_device_kind_enabled: ({ enabled }: any) => update({ shells_enabled: enabled, shells: { ...now.shells, account: now.shells.account || now.shells.default } }),
    set_device_sharing_enabled: ({ localId, enabled }: any) => update({ devices: now.devices.map((d: any) => (d.local_id === localId ? { ...d, enabled } : d)) }),
    take_back_device: ({ deviceId }: any) => void update({ devices: now.devices.map((d: any) => (d.device_id === deviceId ? { ...d, lease: null } : d)) }),
  });
}

const settings = (page: Page) => page.locator('void-dialog.settings');
const row = (page: Page, dialect: string) => settings(page).locator(`[data-device="shell:${dialect}"]`);
const accounts = (page: Page) => page.locator('void-dialog[data-dialog="shell-account"]');
const steps = (page: Page) => page.locator('void-dialog[data-dialog="shell-steps"]');
const choice = (page: Page, account: string) => page.locator(`[data-shell-choice="${account}"]`);
const main = (page: Page) => settings(page).getByRole('switch', { name: 'Share shells with the Fort' });
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const calls = (page: Page): Promise<string[]> => page.evaluate(() => (window as any).__host.calls.map((c: any) => c.cmd).filter((c: string) => /set_shell_account|set_device_kind/.test(c)));

async function open(page: Page, s: Status, scheme: 'light' | 'dark' = 'dark'): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  await page.route((url) => /\/me\/devices\/[^/]+\/[^/]+\/grants$/.test(url.pathname), (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2)!);
    return route.fulfill({ json: { grants: GRANTS[id] ?? [] } });
  });
  await page.addInitScript(mockApp, s);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await settings(page).locator('void-tabs-trigger[value="sharing"]').click();
  const link = settings(page).locator('[data-sharing-kind="shell"]');
  await ((await link.evaluate((el) => el.localName)) === 'a' ? link : link.getByRole('button')).click();
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${dir}/${name}.png` });
}

test.describe('in a wide window', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('has only the switch while shells are off, and turns on with the separate account', async ({ page }) => {
    await open(page, status([shell('posix', 'This computer')], { account: '' }, { shells_enabled: false }));
    await expect(settings(page).locator('.sharing__main')).toHaveText(/^Share shells with the Fort\s*Agents can run commands on this computer\.$/);
    await main(page).click();
    await expect(row(page, 'posix')).toContainText('Ready');
    await expect(settings(page).locator('[data-shell-account]')).toContainText('workfort-shell, cannot approve sudo');
    await expect(accounts(page)).toHaveCount(0);
  });

  test('asks for an account before shells go on, when none is safe here', async ({ page }) => {
    await open(page, status([shell('posix', 'This computer')], NOT_SET_UP, { shells_enabled: false }));
    await main(page).click();
    await expect(accounts(page)).toBeVisible();
    await expect(accounts(page).locator('void-radio[checked]')).toHaveCount(0);
    await expect(accounts(page).getByRole('button', { name: 'Save' })).toBeDisabled();
    // One that isn't allowed can't be chosen, by its text either.
    await choice(page, 'separate').click({ position: { x: 60, y: 40 } });
    await choice(page, 'own_unless_approver').click({ position: { x: 60, y: 40 } });
    await expect(accounts(page).locator('void-radio[checked]')).toHaveCount(0);
    await press(page, 'Cancel');
    await expect(main(page)).not.toBeChecked();
    expect(await calls(page)).toEqual([]);

    await main(page).click();
    await choice(page, 'own').click({ position: { x: 60, y: 40 } });
    await expect(accounts(page).locator('[data-shell-note="approver"]')).toBeVisible();
    await press(page, 'Save');
    await expect(main(page)).toBeChecked();
    await expect(accounts(page)).toHaveCount(0);
    await expect(settings(page).locator('[data-shell-note="approver"]')).toBeVisible();
    expect(await calls(page)).toEqual(['set_shell_account', 'set_device_kind_enabled']);
  });

  test('shows the steps, and chooses the separate account once it is there', async ({ page }) => {
    await open(page, status([shell('posix', 'This computer')], { ...NOT_SET_UP, account: 'own' }));
    await press(page, 'Change…');
    await press(page, 'Show steps…');
    await press(page, 'Check now');
    await expect(steps(page)).toContainText('Not found yet. Run the command, then check again.');
    await page.evaluate(() => { (window as any).__next = 'ready'; });
    await press(page, 'Check now');
    await expect(steps(page)).toHaveCount(0);
    await expect(choice(page, 'separate').locator('void-radio')).toBeChecked();
    expect(await calls(page)).toEqual([]);
    await press(page, 'Save');
    await expect(settings(page).locator('[data-shell-account]')).toContainText('Agents use a separate account');
  });

  test('never goes to another account by itself when the separate one stops', async ({ page }) => {
    await open(page, status(LINUX, { default: 'own_unless_approver', allowed: ['separate', 'own_unless_approver', 'own'], approver: 'no' }));
    await page.evaluate(() => (window as any).__separate('not_answering', 'not_available'));
    await expect(row(page, 'posix')).toContainText('Not available');
    await expect(row(page, 'posix').getByRole('button')).toHaveText(['Edit…']);
    await press(page, 'Change…');
    await expect(accounts(page).locator('void-radio[checked]')).toHaveCount(0);
    await expect(accounts(page).getByRole('button', { name: 'Save' })).toBeDisabled();
    await press(page, 'Cancel');
    await page.evaluate(() => { (window as any).__next = 'ready'; });
    await press(page, 'Check again');
    await expect(row(page, 'posix')).toContainText('Ready');
    await expect(settings(page).locator('[data-shell-note]')).toHaveCount(0);
  });
});

const SIZES = { 1440: { width: 1440, height: 900 }, 390: { width: 390, height: 844 } };
for (const size of [1440, 390] as const) {
  for (const scheme of ['dark', 'light'] as const) {
    test.describe(`screens (${scheme}, ${size})`, () => {
      // With nothing to save, one scheme is enough.
      test.skip(scheme === 'light' && !process.env.SCREENSHOT_DIR, 'SCREENSHOT_DIR not set');
      test.use({ viewport: SIZES[size] });
      const narrow = size === 390;
      const take = (page: Page, name: string) => shot(page, `shells-${name}-${size}-${scheme}`);
      const change = (page: Page) => (narrow ? page.locator('[data-shell-account] button').click() : press(page, 'Change…'));
      /** Nothing is wider than its place. */
      const fits = async (page: Page) => {
        expect(await page.evaluate(() => [...document.querySelectorAll('.shell-account, .shell-page, .shell-choice, .shell-command')]
          .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className))).toEqual([]);
      };

      test('off', async ({ page }) => {
        await open(page, status(LINUX, {}, { shells_enabled: false }), scheme);
        await expect(main(page)).not.toBeChecked();
        await take(page, 'off');
        if (!narrow) return;
        await press(page, 'Back');
        await expect(settings(page).locator('[data-sharing-kind="shell"]')).toContainText('Off');
        await take(page, 'kinds');
      });

      test('one shell, separate account', async ({ page }) => {
        await open(page, status(LINUX), scheme);
        await expect(row(page, 'posix')).toContainText('In use by scope-lead');
        await fits(page);
        await take(page, 'linux-separate');
        await change(page);
        await expect(choice(page, 'separate')).toContainText('Ready, account workfort-shell');
        await expect(choice(page, 'own_unless_approver')).toContainText('Blocked here: you can approve sudo on this computer');
        await fits(page);
        await take(page, 'accounts');
        await choice(page, 'own').locator('void-radio').click();
        await expect(page.locator('.shell-page [data-shell-note="approver"]')).toBeVisible();
        await fits(page);
        await take(page, 'accounts-own');
      });

      test('own account that can approve sudo', async ({ page }) => {
        await open(page, status(LINUX, { account: 'own' }), scheme);
        await expect(page.locator('[data-shell-note="approver"]')).toBeVisible();
        await take(page, 'linux-own');
        if (!narrow) return;
        await row(page, 'posix').getByRole('button').click();
        await expect(settings(page).getByRole('button', { name: /Disconnect/ })).toBeVisible();
        await take(page, 'one-shell');
      });

      test('own account that cannot approve sudo', async ({ page }) => {
        await open(page, status(LINUX, { account: 'own_unless_approver', approver: 'no', allowed: ['separate', 'own_unless_approver', 'own'] }), scheme);
        await expect(page.locator('[data-shell-account]')).toBeVisible();
        await expect(page.locator('[data-shell-note]')).toHaveCount(0);
        await take(page, 'linux-own-unless-approver');
      });

      test('separate account that does not answer', async ({ page }) => {
        await open(page, status([shell('posix', 'This computer', { device_id: null, problem: 'not_available' })], { separate: 'not_answering', allowed: ['own'], default: '' }), scheme);
        await expect(page.locator('[data-shell-note="no-answer"]')).toBeVisible();
        await fits(page);
        await take(page, 'no-answer');
      });

      test('many shells on Windows', async ({ page }) => {
        await open(page, status(WINDOWS, { windows: true, account: 'own_unless_approver', approver: 'no', allowed: ['own_unless_approver', 'own'] }), scheme);
        await expect(settings(page).getByRole('searchbox', { name: 'Search 10 shells' })).toBeVisible();
        await expect(row(page, 'wsl:Debian')).toContainText('Ready · WSL');
        await expect(row(page, 'wsl:Fedora')).toContainText('Not shared · WSL');
        await expect(row(page, 'wsl:Ubuntu-26.04').locator('[data-device-state]')).toHaveText('In use by web-tester');
        await expect(row(page, 'wsl:OracleLinux').locator('[data-device-error]')).toHaveText('Could not start');
        await fits(page);
        await take(page, 'windows');
      });

      test('nothing chosen, and the steps', async ({ page }) => {
        await open(page, status(LINUX, NOT_SET_UP, { shells_enabled: false }), scheme);
        await main(page).click();
        await expect(choice(page, 'separate')).toContainText('Not set up on this computer');
        await fits(page);
        await take(page, 'accounts-none');
        await press(page, 'Show steps…');
        await expect(steps(page)).toContainText('1. Run this command in a terminal. It asks for your password.');
        await fits(page);
        await take(page, 'steps');
        await press(page, 'Check now');
        await expect(steps(page).locator('[data-shell-note="not-ready"]')).toBeVisible();
        await take(page, 'steps-not-found');
      });
    });
  }
}
