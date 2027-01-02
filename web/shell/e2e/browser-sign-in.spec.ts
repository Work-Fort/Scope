// SPDX-License-Identifier: Apache-2.0
/**
 * Signing in with OpenID Connect in a browser: the page asks scope-server where to
 * go, leaves for the provider and comes back signed in. The server's side, with its
 * cookies and checks, is tested in go/scope/internal/server/signin_test.go.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { saveSettings } from './settings';

const PROVIDER = 'https://id.example.com/authorize';

interface Fort {
  signedIn: boolean;
  /** null: the fort doesn't answer. */
  methods: { oidc: boolean; password: boolean } | null;
  /** Where the provider sends the browser back to. */
  back: string;
  /** How the server answers a sign-out. */
  signOut: 'done' | 'here only' | 'refused';
  calls: string[];
}

async function open(page: Page, methods: Fort['methods'], path = CHAT_PATH): Promise<{ shell: ShellHarness; fort: Fort }> {
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  const fort: Fort = { signedIn: false, methods, back: path, signOut: 'done', calls: [] };
  await page.route((url) => url.pathname.startsWith(`/forts/${FORT}/api/`), (route) => {
    const request = route.request();
    const name = new URL(request.url()).pathname.slice(`/forts/${FORT}/api/`.length);
    if (request.method() === 'POST') fort.calls.push(`${name} ${request.postData() ?? ''}`.trim());
    switch (name) {
      case 'session':
        return route.fulfill({ json: fort.signedIn ? { authenticated: true, role: 'user' } : { authenticated: false } });
      case 'sign-in':
        return fort.methods ? route.fulfill({ json: fort.methods }) : route.fulfill({ status: 502 });
      case 'sign-in/start':
        return route.fulfill({ json: { auth_url: `${PROVIDER}?state=s` } });
      case 'sign-out':
        if (fort.signOut === 'refused') return route.fulfill({ status: 502 });
        fort.signedIn = false;
        return fort.signOut === 'done'
          ? route.fulfill({ status: 204 })
          : route.fulfill({ json: { signed_out: true, upstream_ended: false } });
      default:
        return route.fallback();
    }
  });
  await page.route((url) => url.href.startsWith(PROVIDER), (route) =>
    route.fulfill({ contentType: 'text/html', body: `<title>Provider</title><a href="${new URL(fort.back, page.url()).href}">Use a passkey</a>` }));
  await page.goto(path);
  return { shell, fort };
}

const signIn = (page: Page) => page.locator('[data-action="browser-sign-in"]');
const email = (page: Page) => page.locator('void-input[name="email"]');

test('signs in at the provider, comes back to the same page, and signs out', async ({ page }) => {
  const { shell, fort } = await open(page, { oidc: true, password: false }, `${CHAT_PATH}?channel=B`);
  await expect(signIn(page)).toBeVisible();
  await expect(page.getByText('with a passkey')).toBeVisible();
  await expect(email(page)).toHaveCount(0);
  await expect(page.getByText('Sign in with email and password')).toHaveCount(0);

  await signIn(page).click();
  await expect(page).toHaveTitle('Provider');
  expect(fort.calls).toEqual([`sign-in/start {"return_to":"${CHAT_PATH}?channel=B"}`]);

  fort.signedIn = true;
  await page.getByRole('link', { name: 'Use a passkey' }).click();
  await shell.waitForShell();
  await shell.waitForRemote('B');
  expect(await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage), document.cookie])).toEqual([[], [], '']);

  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="logout"]').click();
  await expect(signIn(page)).toBeVisible();
  expect(fort.calls).toContain('sign-out');
});

test('a sign-out that fails says so, and can be tried again', async ({ page }, info) => {
  const { shell, fort } = await open(page, { oidc: true, password: false });
  fort.signedIn = true;
  await page.reload();
  await shell.waitForShell();
  fort.signOut = 'refused';
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="logout"]').click();
  const dialog = page.locator('[data-dialog="sign-out-failed"]');
  await expect(dialog.getByText('You may still be signed in.')).toBeVisible();
  await expect(signIn(page)).toHaveCount(0);
  await page.waitForTimeout(400); // the dialog opens
  await page.screenshot({ path: info.outputPath('sign-out-failed.png') });

  fort.signOut = 'here only';
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await expect(signIn(page)).toBeVisible();
  await expect(page.getByText('You are signed out in this browser, but')).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  await page.screenshot({ path: info.outputPath('signed-out-here-only.png') });
  expect(fort.calls.filter((c) => c.startsWith('sign-out'))).toHaveLength(2);
});

test('keeps email and password behind a disclosure', async ({ page }) => {
  await open(page, { oidc: true, password: true });
  await expect(signIn(page)).toBeVisible();
  await expect(email(page)).toBeHidden();
  await page.getByText('Sign in with email and password').click();
  await expect(email(page)).toBeVisible();
});

test('a fort with email and password only shows them at once', async ({ page }) => {
  await open(page, { oidc: false, password: true });
  await expect(email(page)).toBeVisible();
  await expect(signIn(page)).toHaveCount(0);
});

test('says why a sign-in failed, once', async ({ page }) => {
  await open(page, { oidc: true, password: false }, `${CHAT_PATH}?sign_in_error=declined`);
  await expect(page.getByText('You were not signed in.')).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  await page.reload();
  await expect(signIn(page)).toBeVisible();
  await expect(page.getByText('You were not signed in.')).toHaveCount(0);
});

test('a fort that does not answer can be asked again', async ({ page }) => {
  const { fort } = await open(page, null);
  await expect(page.getByText("Can't reach this Fort's sign-in.")).toBeVisible();
  fort.methods = { oidc: true, password: false };
  await page.locator('[data-action="retry-methods"]').click();
  await expect(signIn(page)).toBeVisible();
});

for (const [device, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 360, height: 740 }]] as const) {
  test(`asks before it goes to a provider on plain HTTP: ${device}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await open(page, { oidc: true, password: true });
    const provider = 'http://id.lan/authorize?state=s';
    await page.route((url) => url.pathname.endsWith('/api/sign-in/start'), (route) => route.fulfill({ json: { auth_url: provider } }));
    await page.route(provider, (route) => route.fulfill({ contentType: 'text/html', body: '<title>HTTP provider</title>' }));
    await signIn(page).click();

    const banner = page.locator('void-banner[data-http-provider]');
    const proceed = banner.getByText('Continue over HTTP');
    await expect(proceed).toBeVisible();
    await page.screenshot({ path: info.outputPath(`http-provider-${device}.png`) });
    // The buttons are below the text, and inside the banner.
    const text = (await banner.locator('void-banner-description').boundingBox())!;
    const actions = (await banner.locator('void-banner-actions').boundingBox())!;
    const box = (await banner.boundingBox())!;
    expect(actions.y).toBeGreaterThanOrEqual(text.y + text.height);
    expect(actions.x + actions.width).toBeLessThanOrEqual(box.x + box.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await proceed.click();
    await expect(page).toHaveTitle('HTTP provider');
  });
}

for (const colorScheme of ['dark', 'light'] as const) {
  for (const [device, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
    test(`fits: ${device}, ${colorScheme}`, async ({ page }, info) => {
      await saveSettings(page, { 'wf-theme': colorScheme });
      await page.setViewportSize(viewport);
      await open(page, { oidc: true, password: true }, `${CHAT_PATH}?sign_in_error=expired`);
      await expect(signIn(page)).toBeVisible();
      await page.screenshot({ path: info.outputPath(`sign-in-${device}-${colorScheme}.png`) });
      await page.getByText('Sign in with email and password').click();
      await expect(email(page)).toBeVisible();
      await page.waitForTimeout(400); // the disclosure opens
      await page.screenshot({ path: info.outputPath(`sign-in-${device}-${colorScheme}-password.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
  }
}
