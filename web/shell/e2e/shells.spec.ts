// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Sharing > Shells in the desktop shell, with the app's commands and the fort's Hive mocked: the
 * shells of this computer. And the app's own window, which shares them, as it is served: the shell's
 * production build under the approval windows' policy.
 *
 * Set `SCREENSHOT_DIR` to also save the screens, at 1440x900 and 390x844, in both colour schemes.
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
    const file = path === '/' ? '/shells.html' : path;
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

const agents = (...ids: string[]) => ids.map((id) => ({ kind: 'agent', id }));
const GRANTS: Record<string, object[]> = {
  posix: agents('scope-lead', 'web-tester'), powershell: agents('support-helper'), 'wsl:Ubuntu-26.04': agents('web-tester', 'a', 'b', 'c'), 'wsl:Debian': agents('web-tester'),
};
const shell = (dialect: string, label: string, over: object = {}) => ({
  local_id: `shell:${dialect}`, kind: 'shell', serial: dialect, label, enabled: true, device_id: `rdev_${dialect}`,
  lease: null, streaming: false, last_error: null, busy: false, recipients: GRANTS[dialect], ...over,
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

/** Plays the app: as there, the page only turns shells off. `__separate` and `__update` are what the app's window leads to. */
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
  w.__update = update;
  Object.assign(w.__host.commands, {
    get_device_bridge_status: () => now,
    check_shell_account: () => (w.__next ? w.__separate(w.__next) : now),
    open_shell_account: () => null,
    open_shell_access: () => null,
    set_device_kind_enabled: ({ enabled }: any) => update({ shells_enabled: enabled }),
    set_device_sharing_enabled: ({ localId, enabled }: any) => update({ devices: now.devices.map((d: any) => (d.local_id === localId ? { ...d, enabled } : d)) }),
    take_back_device: ({ deviceId }: any) => void update({ devices: now.devices.map((d: any) => (d.device_id === deviceId ? { ...d, lease: null } : d)) }),
  });
}

const settings = (page: Page) => page.locator('void-dialog.settings');
const row = (page: Page, dialect: string) => settings(page).locator(`[data-device="shell:${dialect}"]`);
const steps = (page: Page) => page.locator('void-dialog[data-dialog="shell-steps"]');
const choice = (page: Page, account: string) => page.locator(`[data-shell-choice="${account}"]`);
const main = (page: Page) => settings(page).getByRole('switch', { name: 'Share shells with the Fort' });
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const calls = (page: Page, of: RegExp): Promise<object[]> =>
  page.evaluate(([re]) => (window as any).__host.calls.filter((c: any) => new RegExp(re!).test(c.cmd)).map(({ cmd, args }: any) => ({ cmd, args })), [of.source]);

async function open(page: Page, s: Status, scheme: 'light' | 'dark' = 'dark'): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await saveSettings(page, { 'wf-theme': scheme });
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

type About = { task: 'account'; shells?: object; shared?: object[] } | { task: 'access'; allowed?: object[] };
/** The window with what the app answers: 1,200 agents in 1,100 teams, and the accounts as given. */
async function openWindow(page: Page, about: About, { scheme = 'dark', turnOn = true, size = about.task === 'account' ? [560, 720] : [640, 640] } = {}): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(installHostMock);
  const state = {
    theme: scheme, task: about.task, fort_name: 'Home', turn_on: turnOn,
    ...(about.task === 'account' ? { shells: { ...ACCOUNT, ...about.shells }, shared: about.shared } : { shell: { local_id: 'shell:posix', label: 'This computer' } }),
  };
  await page.addInitScript(([state, first]) => {
    const w = window as any;
    let allowed: any[] = first;
    const names = ['scope-lead', 'web-tester', 'support-helper'];
    const agents = Array.from({ length: 1200 }, (_, i) => ({ ID: names[i] ?? `a${i}`, Name: names[i] ?? `agent-${i}`, TeamID: `t${i % 1100}` }));
    const teams = Array.from({ length: 1100 }, (_, i) => ({ id: `t${i}`, slug: `team-${i}`, display_name: `Team ${i}` }));
    w.__shells = (state as any).shells;
    Object.assign(w.__host.commands, {
      shell_window_state: () => state,
      shell_window_check: () => ({ ...(state as any), shells: w.__shells }),
      shell_window_save: () => null,
      shell_window_close: () => null,
      shell_window_agents: () => ({ status: 200, body: JSON.stringify(agents) }),
      shell_window_teams: () => ({ status: 200, body: JSON.stringify({ etag: '1', teams }) }),
      shell_window_allowed: () => allowed,
      shell_window_add: ({ recipients }: any) => (allowed = [...allowed, ...recipients]),
      shell_window_remove: ({ recipients }: any) => (allowed = allowed.filter((g) => !recipients.some((r: any) => r.id === g.id))),
    });
  }, [state, (about.task === 'access' && about.allowed) || []] as const);
  await page.setViewportSize({ width: size[0]!, height: size[1]! });
  await page.goto(origin);
  await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
  await expect(page.locator('[data-fort]')).toHaveText('Fort: Home');
  return problems;
}
const save = (page: Page) => page.locator('[data-access-save]');

test.describe('in a wide window', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('has only the switch while shells are off, which opens the window of the app', async ({ page }) => {
    await open(page, status([shell('posix', 'This computer', off)], {}, { shells_enabled: false }));
    await expect(settings(page).locator('.sharing__main')).toHaveText(/^Share shells with the Fort\s*Agents can run commands on this computer\.$/);
    await main(page).click();
    await expect.poll(() => calls(page, /^open_shell/)).toEqual([{ cmd: 'open_shell_account', args: {} }]);
    // The user hasn't saved there.
    await expect(main(page)).not.toBeChecked();

    await page.evaluate(() => (window as any).__update({ shells_enabled: true }));
    await expect(main(page)).toBeChecked();
    await expect(settings(page).locator('[data-shell-account]')).toContainText('workfort-shell, cannot approve sudo');
    const one = settings(page).getByRole('switch', { name: 'Share This computer with the Fort' });
    await one.click();
    await expect.poll(() => calls(page, /^open_shell_access/)).toEqual([{ cmd: 'open_shell_access', args: { localId: 'shell:posix' } }]);
    await expect(one).not.toBeChecked();
    expect(await calls(page, /^set_device/)).toEqual([]);
  });

  test('edits the account and who can use a shell in the window of the app, and turns off here', async ({ page }) => {
    await open(page, status(LINUX));
    await expect(row(page, 'posix').locator('[data-device-who]')).toHaveText('scope-lead, +1');
    await press(page, 'Change…');
    await row(page, 'posix').getByRole('button', { name: 'Edit who can use This computer' }).click();
    await expect.poll(() => calls(page, /^open_shell/)).toEqual([{ cmd: 'open_shell_account', args: {} }, { cmd: 'open_shell_access', args: { localId: 'shell:posix' } }]);
    await settings(page).getByRole('switch', { name: 'Share This computer with the Fort' }).click();
    await main(page).click();
    await expect(main(page)).not.toBeChecked();
    expect(await calls(page, /^set_device/)).toEqual([
      { cmd: 'set_device_sharing_enabled', args: { localId: 'shell:posix', enabled: false } }, { cmd: 'set_device_kind_enabled', args: { kind: 'shell', enabled: false } },
    ]);
  });

  test('says that the separate account stopped, until it is there again', async ({ page }) => {
    await open(page, status(LINUX));
    await page.evaluate(() => (window as any).__separate('not_answering', 'not_available'));
    await expect(row(page, 'posix')).toContainText('Not available');
    await expect(row(page, 'posix').getByRole('button')).toHaveText(['Edit…']);
    await page.evaluate(() => { (window as any).__next = 'ready'; });
    await press(page, 'Check again');
    await expect(row(page, 'posix')).toContainText('Ready');
    await expect(settings(page).locator('[data-shell-note]')).toHaveCount(0);
  });
});

test.describe('the window of the app', () => {
  test('asks for an account when none is safe here, and closes without a change', async ({ page }) => {
    const problems = await openWindow(page, { task: 'account', shells: NOT_SET_UP });
    await expect(page.locator('void-radio[checked]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
    // One that isn't allowed can't be chosen, by its text either.
    await choice(page, 'separate').click({ position: { x: 60, y: 40 } });
    await choice(page, 'own_unless_approver').click({ position: { x: 60, y: 40 } });
    await expect(page.locator('void-radio[checked]')).toHaveCount(0);
    await press(page, 'Cancel');
    await expect.poll(() => calls(page, /_(close|save)$/)).toEqual([{ cmd: 'shell_window_close', args: {} }]);
    await choice(page, 'own').click({ position: { x: 60, y: 40 } });
    await expect(page.locator('[data-shell-note="approver"]')).toBeVisible();
    await press(page, 'Save');
    await expect.poll(() => calls(page, /_save$/)).toEqual([{ cmd: 'shell_window_save', args: { account: 'own' } }]);
    expect(problems).toEqual([]);
  });

  test('shows the steps, and chooses the separate account once it is there', async ({ page }) => {
    const problems = await openWindow(page, { task: 'account', shells: { ...NOT_SET_UP, account: 'own' } }, { turnOn: false });
    await press(page, 'Show steps…');
    await press(page, 'Check now');
    await expect(steps(page)).toContainText('Not found yet. Run the command, then check again.');
    await page.evaluate(() => { const w = window as any; w.__shells = { ...w.__shells, separate: 'ready', allowed: ['separate', 'own'] }; });
    await press(page, 'Check now');
    await expect(steps(page)).toHaveCount(0);
    await expect(choice(page, 'separate').locator('void-radio')).toBeChecked();
    await press(page, 'Save');
    await expect.poll(() => calls(page, /_save$/)).toEqual([{ cmd: 'shell_window_save', args: { account: 'separate' } }]);
    expect(problems).toEqual([]);
  });

  test('turns a shell on for those who are on the list', async ({ page }) => {
    const problems = await openWindow(page, { task: 'access', allowed: agents('scope-lead', 'web-tester', 'support-helper') });
    await expect(page.locator('[data-access-pane="allowed"] .who-dialog__name')).toHaveText(['scope-lead', 'web-tester', 'support-helper']);
    await expect(save(page)).toHaveText('Turn on for 3');
    await page.locator('[data-access-pane="allowed"] [data-grantee="agent:web-tester"]').click();
    await expect(save(page)).toHaveText('Remove 1');
    await save(page).click();
    await expect(save(page)).toHaveText('Turn on for 2');
    await save(page).click();
    await expect.poll(() => calls(page, /_(add|remove|close)$/)).toEqual([
      { cmd: 'shell_window_remove', args: { recipients: agents('web-tester') } }, { cmd: 'shell_window_add', args: { recipients: [] } }, { cmd: 'shell_window_close', args: {} },
    ]);
    expect(problems).toEqual([]);
  });

  test('finds one of 1,200 agents, while nobody can use the shell yet', async ({ page }) => {
    const problems = await openWindow(page, { task: 'access' });
    await page.getByRole('searchbox', { name: 'Search 1,200 agents' }).fill('agent-1100');
    await page.locator('[data-access-pane="agent"] [data-grantee="agent:a1100"]').click();
    await expect(save(page)).toHaveText('Add 1');
    await save(page).click();
    await expect(page.locator('[data-access-count]')).toHaveText('1');
    expect(await calls(page, /_(add|close)$/)).toEqual([{ cmd: 'shell_window_add', args: { recipients: agents('a1100') } }]);
    expect(problems).toEqual([]);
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
      /** Nothing is wider than its place. */
      const fits = async (page: Page) => {
        expect(await page.evaluate(() => [...document.querySelectorAll('.shell-account, .shell-page, .shell-choice, .shell-command, .shells-window, .shells-window__body, .who-dialog__actions')]
          .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className))).toEqual([]);
      };
      const window = (page: Page, about: About, turnOn = true) => openWindow(page, about, { scheme, turnOn, ...(narrow ? { size: [390, 844] } : {}) });
      /** Room for a finger in a narrow window. */
      const tall = async (page: Page, names: string[]) => {
        if (!narrow) return;
        for (const name of names) {
          const box = await page.locator('void-button').filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) }).boundingBox();
          expect(box!.height, name).toBeGreaterThanOrEqual(44);
        }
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
        if (narrow) await expect(page.locator('[data-shell-account]')).toHaveText(/Account for agents\s*Separate account/);
      });

      test('the accounts', async ({ page }) => {
        await window(page, { task: 'account' }, false);
        await expect(choice(page, 'separate')).toContainText('Ready, account workfort-shell');
        await expect(choice(page, 'own_unless_approver')).toContainText('Blocked here: you can approve sudo on this computer');
        await fits(page);
        await tall(page, ['Cancel', 'Save']);
        await take(page, 'accounts');
        await choice(page, 'own').locator('void-radio').click();
        await expect(page.locator('.shell-page [data-shell-note="approver"]')).toBeVisible();
        await fits(page);
        await take(page, 'accounts-own');
      });

      test('the accounts, with what goes on again', async ({ page }) => {
        const shared = [
          { local_id: 'shell:posix', label: 'This computer', recipients: [...agents('scope-lead', 'web-tester'), { kind: 'team', id: 't7' }] },
          { local_id: 'shell:wsl:Debian', label: 'Debian', recipients: Array.from({ length: 300 }, (_, i) => ({ kind: 'agent', id: `a${i + 3}` })) },
        ];
        await window(page, { task: 'account', shared });
        await expect(page.locator('[data-shared-shell="shell:posix"]')).toHaveText(/This computer\s*scope-lead, web-tester, Team 7/);
        // Everybody is named, however many there are, and the answers stay in reach.
        await expect(page.locator('[data-shared-shell="shell:wsl:Debian"]')).toContainText('agent-302');
        await expect(page.getByRole('button', { name: 'Save' })).toBeInViewport({ ratio: 1 });
        await fits(page);
        await page.locator('[data-shared]').evaluate((el) => el.scrollIntoView());
        await take(page, 'accounts-shared');
      });

      test('who can use a shell', async ({ page }) => {
        await window(page, { task: 'access', allowed: agents('scope-lead', 'web-tester', 'support-helper') });
        await expect(save(page)).toHaveText('Turn on for 3');
        await fits(page);
        await tall(page, ['Turn on for 3']);
        await take(page, 'access-turn-on');
      });

      test('nobody can use a shell yet', async ({ page }) => {
        await window(page, { task: 'access' });
        await page.getByRole('searchbox', { name: 'Search 1,200 agents' }).fill('web');
        await page.locator('[data-access-pane="agent"] [data-grantee="agent:web-tester"]').click();
        await expect(save(page)).toHaveText('Add 1');
        await fits(page);
        await take(page, 'access-add');
      });

      test('own account that can approve sudo', async ({ page }) => {
        await open(page, status(LINUX, { account: 'own' }), scheme);
        await expect(page.locator('[data-shell-note="approver"]')).toBeVisible();
        if (narrow) await expect(page.locator('[data-shell-account]')).toHaveText(/Account for agents\s*Your account/);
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
        await window(page, { task: 'account', shells: NOT_SET_UP });
        await expect(choice(page, 'separate')).toContainText('Not set up on this computer');
        await fits(page);
        await take(page, 'accounts-none');
        await press(page, 'Show steps…');
        await expect(steps(page)).toContainText('1. Run this command in a terminal. It asks for your password.');
        await fits(page);
        await tall(page, ['Copy', 'Close', 'Check now']);
        await take(page, 'steps');
        await press(page, 'Check now');
        await expect(steps(page).locator('[data-shell-note="not-ready"]')).toBeVisible();
        await take(page, 'steps-not-found');
      });
    });
  }
}
