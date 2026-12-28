// SPDX-License-Identifier: Apache-2.0
/**
 * The shell on a loopback host (`docs/frontend/host-bridge.md`): real requests
 * with the page token, and settings that outlive a launch. Each launch is a
 * browser context of its own, so its storage is empty, as with a new origin.
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

const TOKEN = 'page-token-of-the-test';

interface Sent { path: string; type: string; token: string | undefined }

async function launch(browser: Browser, settings: Map<string, string>, sent: Sent[], path = CHAT_PATH): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('request', (r) => sent.push({
    path: new URL(r.url()).pathname, type: r.resourceType(), token: r.headers()['x-workfort-loopback'],
  }));
  await page.addInitScript((token) => {
    (window as any).__WORKFORT_HOST__ = {
      version: 1, transport: 'loopback', platform: 'desktop', token, hourCycle: 'h12',
      capabilities: ['get_oidc_session', 'check_oidc_session', 'get_shell_preferences', 'set_shell_preferences'],
    };
  }, TOKEN);
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  await page.route('**/_host/invoke', async (route) => {
    const { command, args } = route.request().postDataJSON();
    if (command === 'get_shell_preferences') return route.fulfill({ json: { preferences: Object.fromEntries(settings) } });
    if (command === 'check_oidc_session') return route.fulfill({ json: { authenticated: true, identity: { role: 'user' } } });
    if (command === 'set_shell_preferences') {
      for (const [k, v] of Object.entries(args.changes as Record<string, string | null>)) {
        if (v === null) settings.delete(k);
        else settings.set(k, v);
      }
    }
    return route.fulfill({ json: null });
  });
  await page.goto(path);
  await shell.waitForShell();
  return page;
}

const openSettings = async (page: Page) => {
  await page.locator('void-button[aria-label="Menu"]').click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await expect(page.locator('void-segmented-control[aria-label="Clock format"]')).toBeVisible();
};

test('settings outlive a launch, and requests carry the token', async ({ browser }) => {
  const settings = new Map<string, string>();
  const sent: Sent[] = [];
  const first = await launch(browser, settings, sent);
  await expect(first.locator('html')).toHaveAttribute('data-hour-cycle', 'h12');
  await openSettings(first);
  await first.locator('void-segmented-control[aria-label="Clock format"]').getByText('24-hour').click();
  await first.locator('void-segmented-control[aria-label="Colour scheme"]').getByText('Light').click();
  await expect(first.locator('html')).toHaveAttribute('data-hour-cycle', 'h23');
  await expect.poll(() => [settings.get('wf-clock'), settings.get('wf-theme')]).toEqual(['h23', 'light']);
  await expect.poll(() => settings.get('wf-last-location-v1')).toContain('/chat');
  expect(await first.evaluate(() => Object.keys(localStorage))).toEqual([]);
  await first.context().close();

  const second = await launch(browser, settings, sent, '/');
  await expect(second.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(second.locator('html')).toHaveAttribute('data-hour-cycle', 'h23');
  await expect(second).toHaveURL(new RegExp(`/forts/${FORT}/chat`));
  await second.context().close();

  const calls = sent.filter((r) => r.type === 'fetch' && /^\/(api|forts|_host)\//.test(r.path));
  expect(calls.length).toBeGreaterThan(4);
  expect(calls.filter((r) => r.token !== TOKEN)).toEqual([]);
});

test('the page cannot read the token from the host object', async ({ browser }) => {
  const page = await launch(browser, new Map(), []);
  const host = await page.evaluate(() => JSON.stringify((window as any).__WORKFORT_HOST__));
  expect(host).toContain('"transport":"loopback"');
  expect(host).not.toContain(TOKEN);
  await page.context().close();
});
