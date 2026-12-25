// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window for agents' `sudo` requests: the list, Review, and
 * the note about them in the main window. Rust's side of it is a stand-in.
 *
 * Set `SCREENSHOT_DIR` to also save the window in both themes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness, installTauriMock } from './harness';

const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
const EVENT = 'workfort://sudo-approvals';

interface Fake {
  id: string;
  argv: string[];
  command: string;
  [field: string]: unknown;
}

const request = (id: string, over: Partial<Fake> = {}): Fake => ({
  id,
  requester: 'agent-dev',
  host: 'workstation',
  command: 'systemctl restart nginx',
  argv: ['/usr/bin/systemctl', 'restart', 'nginx'],
  is_script: false,
  warnings: 0,
  created_at: NOW - 185_000,
  expires_at: null,
  answering: false,
  cwd: '/',
  executable: '/usr/bin/systemctl',
  script: null,
  details: null,
  warning_texts: [],
  ...over,
});

/** What `state.rs` does, as far as the page can tell. */
function installFakeRust({ requests, view }: { requests: any[]; view: any }): void {
  const w = window as any;
  const s = (w.__sudo = { connected: true, view, requests, notices: [] as any[] });
  const changed = () => w.__tauriEmit('workfort://sudo-approvals', { open: s.requests.length, notices: s.notices.length });
  w.__sudoAnswers = [];
  w.__sudoChanged = changed;
  w.__tauriCommands = {
    sudo_approval_state: () => structuredClone(s),
    sudo_approval_request: ({ id }: any) => structuredClone(s.requests.find((r) => r.id === id) ?? null),
    sudo_approval_show: ({ id }: any) => {
      s.view = id ? { kind: 'review', id, from_list: true } : { kind: 'list' };
      changed();
    },
    sudo_approval_answer: ({ id, approve }: any) => {
      w.__sudoAnswers.push([id, approve]);
      s.requests = s.requests.map((r) => (r.id === id ? { ...r, answering: true } : r));
      changed();
    },
    sudo_approval_dismiss_notice: ({ id }: any) => {
      s.notices = s.notices.filter((n) => n.id !== id);
      changed();
    },
  };
}

async function open(page: Page, requests: Fake[], view: unknown, scheme = 'dark'): Promise<void> {
  await page.clock.install({ time: NOW });
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  await page.addInitScript(installTauriMock);
  await page.addInitScript(installFakeRust, { requests, view });
  await page.setViewportSize({ width: 680, height: 620 });
  await page.goto('/sudo-approval.html');
}

const review = (id: string, from_list = false) => ({ kind: 'review', id, from_list });
const approve = (page: Page) => page.locator('[data-approve]');
const answers = (page: Page) => page.evaluate(() => (window as any).__sudoAnswers);

test('Review shows all of a request, and typing never approves it', async ({ page }) => {
  await open(page, [request('a')], review('a'));
  await expect(page.locator('h1')).toHaveText('agent-dev wants to run a command as root');
  await expect(page.getByRole('region', { name: 'Command' })).toHaveText('/usr/bin/systemctl restart nginx');
  await expect(page.locator('[data-folder]')).toHaveText('/');
  await expect(page.locator('.sudo-meta').first()).toContainText('3 minutes ago');
  // No countdown for a request that waits as long as it takes.
  await expect(page.locator('[data-countdown]')).toHaveCount(0);

  // Not in the first moment, and nothing has the focus.
  await expect(approve(page)).toHaveJSProperty('disabled', true);
  await page.keyboard.type(' y\n');
  await page.clock.runFor(1_100);
  await expect(approve(page)).toHaveJSProperty('disabled', false);
  await page.keyboard.type(' y\n');
  expect(await answers(page)).toEqual([]);

  await approve(page).click();
  expect(await answers(page)).toEqual([['a', true]]);
  await expect(approve(page)).toHaveJSProperty('disabled', true);
  await expect(page.locator('[data-deny]')).toHaveJSProperty('disabled', true);
});

test('the list opens a request and comes back', async ({ page }) => {
  await open(page, [request('a'), request('b', { command: 'pacman -Syu', warnings: 2, is_script: true })], { kind: 'list' });
  await expect(page.locator('[data-request]')).toHaveCount(2);
  await expect(page.locator('[data-request=b]')).toContainText('2 warnings');
  await page.locator('[data-request=b]').click();
  await expect(page.locator('h1')).toContainText('as root');
  await page.getByRole('button', { name: 'All Requests' }).click();
  // Answered elsewhere.
  await page.evaluate(() => {
    const w = window as any;
    w.__sudo.requests = [w.__sudo.requests[0]];
    w.__sudoChanged();
  });
  await expect(page.locator('[data-request]')).toHaveCount(1);
});

test('a countdown runs only for a request that expires, and ends Approve', async ({ page }) => {
  await open(page, [request('a', { expires_at: NOW + 90_000 })], review('a'));
  await expect(page.locator('[data-countdown]')).toHaveText(/^Expires in 1:(30|29|28)$/);
  await page.clock.runFor(2_000);
  await expect(approve(page)).toHaveJSProperty('disabled', false);
  await page.clock.runFor(90_000);
  await expect(page.locator('[data-countdown]')).toHaveText('Expired');
  await expect(approve(page)).toHaveJSProperty('disabled', true);
});

test('what an agent wrote is plain text with its hidden characters shown', async ({ page }) => {
  const evil = '<img src=x onerror="window.__pwned=1"> **bold** \u202egnp.exe\u202c \u200b\u0007 שלום';
  await open(
    page,
    [
      request('a', {
        argv: ['/usr/bin/echo', `${evil}\nnext`],
        cwd: '/srv/\u200bx',
        script: `#!/bin/sh\n\techo ${evil}\r\n`,
        details: `| a | b |\n${evil}`,
        warning_texts: [`file ${evil}`],
      }),
    ],
    review('a'),
  );
  const command = page.getByRole('region', { name: 'Command' });
  await expect(command).toContainText('<img src=x');
  await expect(command).toContainText('⟨U+202E⟩gnp.exe⟨U+202C⟩ ⟨U+200B⟩⟨U+0007⟩ שלום⟨U+000A⟩');
  await expect(page.locator('[data-folder]')).toHaveText('/srv/⟨U+200B⟩x');
  const script = page.getByRole('region', { name: 'Script' });
  expect(await script.evaluate((el) => el.textContent)).toContain('#!/bin/sh\n\techo <img');
  await expect(script).toContainText('⟨U+000D⟩');
  await expect(page.locator('[data-details]')).toContainText('Produced on this computer');
  await expect(page.locator('.sudo-warnings li')).toContainText('⟨U+202E⟩');
  await expect(page.locator('.sudo-window img, .sudo-window b, .sudo-window strong, .sudo-window table')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
});

const MIB = 1024 * 1024;
const LARGEST: Record<string, string> = {
  'many lines': '#!/bin/sh\n' + 'echo "a line of a script"\n'.repeat(40_000),
  'one line': '#!/bin/sh\n' + 'x '.repeat(MIB / 2 - 10),
  'only hidden characters': '#!/bin/sh\n' + '\u0001'.repeat(MIB - 20),
  'hidden characters between others': '#!/bin/sh\n' + 'a\u0001'.repeat(MIB / 2 - 10),
};
for (const [name, script] of Object.entries(LARGEST)) {
  test(`Review stays usable with 1 MiB of ${name}`, async ({ page }) => {
    await open(page, [request('a', { script, details: script })], review('a'));
    await expect(page.getByRole('region', { name: 'Script' })).toContainText('#!/bin/sh', { timeout: 20_000 });
    const started = Date.now();
    await page.getByRole('region', { name: 'Script' }).evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return new Promise((done) => requestAnimationFrame(() => done(el.scrollTop)));
    });
    await page.clock.runFor(1_100);
    await page.locator('[data-deny]').click();
    expect(await answers(page)).toEqual([['a', false]]);
    const took = Date.now() - started;
    test.info().annotations.push({ type: 'scroll to the end and answer', description: `${took} ms` });
    expect(took).toBeLessThan(10_000);
  });
}

test('an agent that could not be told is listed until dismissed', async ({ page }) => {
  await open(page, [], { kind: 'list' });
  await expect(page.locator('.sudo-empty')).toHaveText('No requests are waiting.');
  await page.evaluate(() => {
    const w = window as any;
    w.__sudo.notices = [{ id: 'abc', result: 'completed', why: 'Flow refused it (error 422)' }];
    w.__sudoChanged();
  });
  await expect(page.locator('[data-notice=abc]')).toContainText('Its request has ended');
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.locator('[data-notice]')).toHaveCount(0);
});

test('the main window says how many are waiting and opens the list', async ({ page }) => {
  const h = new ShellHarness(page, 'tauri');
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  const banner = page.locator('.shell-banners void-banner');
  await expect.poll(() => page.evaluate((e) => (window as any).__tauriListening(e), EVENT)).toBe(true);
  await page.evaluate((e) => (window as any).__tauriEmit(e, { open: 2, notices: 0 }), EVENT);
  await expect(banner).toContainText('2 sudo requests are waiting');
  await banner.getByRole('button', { name: 'Show' }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__tauriInvokes.includes('sudo_approval_open')))
    .toBe(true);

  // Closed: fewer requests don't bring it back, one more does.
  await banner.getByRole('button', { name: 'Dismiss' }).click();
  await page.evaluate((e) => (window as any).__tauriEmit(e, { open: 1, notices: 0 }), EVENT);
  await expect(banner).toHaveCount(0);
  await page.evaluate((e) => (window as any).__tauriEmit(e, { open: 2, notices: 0 }), EVENT);
  await expect(banner).toHaveCount(1);
  await page.evaluate((e) => (window as any).__tauriEmit(e, { open: 0, notices: 0 }), EVENT);
  await expect(banner).toHaveCount(0);
});

const dir = process.env.SCREENSHOT_DIR;
if (dir) {
  const script = `#!/bin/bash\nset -euo pipefail\n\n# Move the logs to the new disk\nsystemctl stop nginx\nrsync -a /var/log/nginx/ /srv/logs/nginx/\nrm -rf /var/log/nginx\nln -s /srv/logs/nginx /var/log/nginx\nsystemctl start nginx\n`;
  const long = `for f in /etc/nginx/sites-enabled/*; do\n  echo "$f"; grep -Hn "listen" "$f" | sed -e "s/:80/:8080/" >> /srv/reports/listening-ports-before-the-change.txt\ndone`;
  const shots: Record<string, [Fake[], unknown]> = {
    command: [[request('a')], review('a')],
    long: [[request('a', {
      argv: ['/usr/bin/bash', '-c', long], executable: '/usr/bin/bash', warnings: 1,
      warning_texts: ['bash is a shell or interpreter: it can run anything'],
    })], review('a')],
    script: [[request('a', {
      argv: ['/usr/bin/bash', '/var/lib/workfort-sudo-approver/requests/5c1d/script', '--verbose'],
      executable: '/usr/bin/bash', cwd: '/home/agent-dev/site', script, is_script: true, expires_at: NOW + 245_000, warnings: 2,
      warning_texts: [
        'The folder "/home/agent-dev/site" can be changed by others until the command runs, and programs may read settings from it',
        'The script contains control or invisible characters',
      ],
    })], review('a')],
    list: [[
      request('a', { created_at: NOW - 7_400_000 }),
      request('b', { command: '/usr/bin/bash /var/lib/workfort-sudo-approver/requests/5c1d/script --verbose', is_script: true, warnings: 2, expires_at: NOW + 245_000 }),
      request('c', { command: 'pacman -S --needed postgresql', created_at: NOW - 4_000 }),
    ], { kind: 'list' }],
  };
  for (const [name, [requests, view]] of Object.entries(shots)) {
    for (const scheme of ['dark', 'light']) {
      test(`screenshot ${name} ${scheme}`, async ({ page }) => {
        if (name === 'script') requests[0].script = script.replace('ln -s /srv/logs/', 'ln -s /srv/logs/\u200b');
        await open(page, requests, view, scheme);
        await expect(page.locator('h1')).toBeVisible();
        await page.clock.runFor(1_100);
        if ((view as any).kind === 'review') await expect(approve(page)).toHaveJSProperty('disabled', false);
        await page.screenshot({ path: `${dir}/sudo-${name}-${scheme}.png` });
      });
    }
  }
}
