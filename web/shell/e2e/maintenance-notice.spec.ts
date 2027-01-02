// SPDX-License-Identifier: Apache-2.0
/**
 * Maintenance notices of the fort's operator: one alert of passive text, whose
 * dismissal the server remembers.
 *
 * Set `SCREENSHOT_DIR` to also save it at desktop and phone width.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

test.use({ timezoneId: 'America/Chicago', locale: 'en-US' });

const alert = (page: Page) => page.locator('[data-maintenance-notice]');
const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const notice = (id: string, severity: string, fields: Record<string, unknown> = {}) => ({
  id, issuer: 'ops', revision: '1', severity: `MAINTENANCE_NOTICE_SEVERITY_${severity}`, published_at: at(-60), expires_at: at(300), title: id, body: id, ...fields,
});
const ROLLOUT = notice('rollout', 'WARNING', {
  title: 'Planned update tonight',
  body: 'The Fort restarts once. Running work continues after it.',
  starts_at: '2099-01-03T04:00:00Z',
  ends_at: '2099-01-03T04:30:00Z',
});

/** The fort with notices, which keeps what was dismissed as Pylon does. */
async function openShell(page: Page, notices: ReturnType<typeof notice>[], path = CHAT_PATH) {
  const h = new ShellHarness(page, 'web');
  const server = { notices, dismissed: new Map<string, string>() };
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), 'dark');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await h.install();
  await page.route((url) => url.pathname === `/forts/${FORT}/api/services`, (route) =>
    route.fulfill({ json: {
      fort: FORT, services: h.serviceEntries(), conflicts: [],
      maintenance_notices: server.notices.filter((n) => server.dismissed.get(n.id) !== n.revision),
    } }));
  await page.route((url) => url.pathname.startsWith(`/forts/${FORT}/api/maintenance-notices/`), (route) => {
    server.dismissed.set(new URL(route.request().url()).pathname.split('/').at(-2)!, route.request().postDataJSON().revision);
    return route.fulfill({ status: 204 });
  });
  await page.goto(path);
  await h.waitForShell();
  return { h, server };
}

test('Dismiss holds after a reload, until a new revision', async ({ page }) => {
  const { h, server } = await openShell(page, [ROLLOUT, notice('patch', 'INFO')]);
  const stored = () => page.evaluate(() => JSON.stringify([Object.keys(localStorage).sort(), Object.keys(sessionStorage).sort()]));
  await expect(alert(page)).toHaveCount(1);
  await expect(alert(page)).toContainText('Planned update tonight');
  await expect(alert(page)).toContainText(/Jan 2, 10:00\sPM to 10:30\sPM/);
  await expect(alert(page)).toContainText('1 more notice');
  const before = await stored();
  await alert(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(alert(page)).toHaveAttribute('data-maintenance-notice', 'patch');
  await expect(alert(page)).not.toContainText('more notice');
  expect([...server.dismissed]).toEqual([['rollout', '1']]);
  expect(await stored()).toBe(before);

  await page.reload();
  await h.waitForShell();
  await expect(alert(page)).toHaveAttribute('data-maintenance-notice', 'patch');
  server.notices = [{ ...ROLLOUT, revision: '2', title: 'Update moved' }];
  await page.clock.fastForward(31_000);
  await expect(alert(page)).toContainText('Update moved');
});

test('a notice goes when it expires, and its text never becomes a page', async ({ page }) => {
  await openShell(page, [notice('x', 'URGENT', {
    title: '<b>Title</b>', body: '<img src="/forts/home/evil" onerror="window.hacked=1"> [link](https://evil.example)', expires_at: at(5),
  })]);
  await expect(alert(page)).toContainText('<b>Title</b>');
  await expect(alert(page)).toContainText('<img src=');
  await expect(alert(page).locator('a, img, b')).toHaveCount(0);
  await expect(alert(page).getByRole('button')).toHaveText(['Dismiss']);
  expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
  await page.route((url) => url.pathname.endsWith('/api/services'), (route) => route.abort()); // no answer says so
  await page.clock.fastForward(5 * 60_000);
  await expect(alert(page)).toHaveCount(0);
});

test('a long text on a phone scrolls inside, with Dismiss in reach', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openShell(page, [notice('long', 'INFO', { title: 'Long', body: Array.from({ length: 80 }, (_, i) => `Line ${i}`).join('\n') })]);
  const text = alert(page).locator('.maintenance-notice__text');
  expect(await text.evaluate((el) => [el.scrollHeight > el.clientHeight, el.clientHeight <= innerHeight * 0.4 + 1])).toEqual([true, true]);
  await alert(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(alert(page)).toHaveCount(0);
});

/** All that is at the top centre leaves the bar free and, on a phone, is as wide as the screen but for 10px on each side. */
async function belowTheBar(page: Page, width: number) {
  const bar = (await page.locator('.shell-nav').boundingBox())!;
  let end = bar.y + bar.height;
  for (const card of await page.locator('.shell-banners > void-toast').all()) {
    const box = (await card.boundingBox())!;
    expect(box.y).toBeGreaterThan(end);
    expect(box.y - end).toBeLessThan(14);
    end = box.y + box.height;
    expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThan(1);
    if (width < 640) expect(Math.round(box.width)).toBe(width - 20);
  }
}

for (const width of [1440, 390]) {
  test(`a critical alert joins the notice below the top bar, ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { h } = await openShell(page, [ROLLOUT]);
    await h.sendCritical('#human-needed', 'Approval link expires in 15 minutes');
    await expect(page.locator('.shell-banners > void-toast')).toHaveCount(2);
    await belowTheBar(page, width);
    await page.evaluate(() => { document.documentElement.style.fontSize = '150%'; }); // larger text
    await belowTheBar(page, width);
    await alert(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.locator('.shell-banners > void-toast')).toHaveCount(1);
    expect((await page.locator('.shell-banners > void-toast').boundingBox())!.y).toBeLessThan(40); // where it always is
  });
}

/** Moments of today in the page's time zone (UTC-6 on that day). */
const NOW = new Date('2027-01-02T18:00:00Z');
const TONIGHT = { ...ROLLOUT, starts_at: '2027-01-03T04:00:00Z', ends_at: '2027-01-03T04:30:00Z', published_at: '2027-01-02T12:00:00Z', expires_at: '2027-01-03T05:00:00Z' };
const LONG = {
  ...TONIGHT,
  title: 'Security update for every app in this Fort',
  body: 'All apps restart one after the other, so each is away for about a minute. Running agents pause and then continue on their own. '
    + 'Messages and files that you send during the update arrive when Chat is back. You do not need to do anything.',
};
const LATER = [notice('a', 'INFO', { expires_at: TONIGHT.expires_at }), notice('b', 'INFO', { expires_at: TONIGHT.expires_at })];

for (const [name, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]] as const) {
  for (const [kind, notices] of [['one', [TONIGHT]], ['long', [LONG, ...LATER]]] as const) {
    test(`the alert fits a ${name}, ${kind}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.clock.setSystemTime(NOW);
      const { h } = await openShell(page, [...notices], `/forts/${FORT}/status`);
      await page.clock.setSystemTime(NOW);
      await page.reload();
      await h.waitForShell();
      await expect(alert(page)).toContainText(/Today, 10:00\sPM to 10:30\sPM/);
      await expect(alert(page)).toContainText(kind === 'long' ? '2 more notices' : 'The Fort restarts once');
      await belowTheBar(page, width);
      const dir = process.env.SCREENSHOT_DIR;
      if (dir) await page.screenshot({ path: `${dir}/maintenance-${kind}-${name}-dark.png` });
    });
  }
}
