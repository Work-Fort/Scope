// SPDX-License-Identifier: Apache-2.0
/**
 * Handing a hardware-key ceremony to the browser and coming back, in a real
 * browser. The ceremony's own page and the key are stood in for: this doesn't show
 * that a real key works. Set `CEREMONY_SCREENSHOTS=<dir>` to save screenshots.
 */
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { CeremonyErrorCode, CeremonyRequestSchema, CeremonyState, toWireJson } from '@workfort/proto';
import { CHAT_PATH, FORT, ShellHarness, type Mode } from './harness';

const SHOTS = process.env.CEREMONY_SCREENSHOTS;
const HANDOFF = { transaction_id: 'cer_1', ceremony_origin_id: 'keys', ceremony_registration_revision: '7' };
const PAGE = 'https://keys.fort.example/.well-known/workfort/ceremony/cer_1';

class Fort extends ShellHarness {
  state = CeremonyState.PENDING;
  errorCode = CeremonyErrorCode.UNSPECIFIED;
  origin = { id: 'keys', origin: 'https://keys.fort.example', rp_id: 'keys.fort.example', revision: '7' };
  reads = 0;
  down = false;
  stream?: WebSocketRoute;
  constructor(page: Page, mode: Mode = 'web') {
    super(page, mode);
  }
  body(): unknown {
    const pin = { ceremonyOriginId: 'keys', ceremonyRegistrationRevision: 7n };
    return toWireJson(CeremonyRequestSchema, create(CeremonyRequestSchema, {
      state: this.state, errorCode: this.errorCode,
      binding: {
        requestId: 'cer_1', ...pin, action: 'install-credentials', recipientId: 'secret-sync', targetNodeId: 'node-02',
        sourceRevisionDigest: 'sha256:3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855a',
        expiresAt: timestampFromMs(Date.now() + 600_000),
      },
      handoff: this.state === CeremonyState.PENDING ? { transactionId: 'cer_1', ...pin } : undefined,
    }));
  }
  async open(path = CHAT_PATH): Promise<void> {
    await this.install();
    await this.page.route((url) => url.pathname.startsWith(`/forts/${FORT}/api/flow/v1/ceremonies/`), (route) => {
      this.reads += 1;
      if (this.down) return route.fulfill({ status: 502 });
      return route.request().url().endsWith('/cer_1') ? route.fulfill({ json: this.body() }) : route.fulfill({ status: 404 });
    });
    await this.page.route(`**/forts/${FORT}/api/ceremony-origins`, (route) => route.fulfill({ json: { ceremony_origins: [this.origin] } }));
    await this.page.context().route('https://keys.fort.example/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>Ceremony</title>' }));
    await this.page.routeWebSocket(/\/ws\/flow\/v1\/notifications\/subscribe$/, (ws) => { this.stream = ws; });
    // The browser's own answer depends on the machine.
    await this.page.addInitScript(() => {
      (window as any).PublicKeyCredential = { getClientCapabilities: async () => (window as any).__caps ?? {} };
    });
    await this.page.goto(path);
    await this.waitForShell();
  }
  /** What a service's interface does. The result ends up in `window.__result`. */
  async handOff(handoff: unknown = HANDOFF): Promise<void> {
    await this.page.evaluate((h) => {
      void (window as any).__WORKFORT_CEREMONY__.open(h).then((r: unknown) => { (window as any).__result = r; });
    }, handoff);
    await expect(this.at('PENDING')).toBeVisible();
  }
  at(state: string) {
    return this.page.locator(`[data-ceremony-state="${state}"]`);
  }
  wake(id = 'cer_1', state = 'CEREMONY_STATE_READY'): void {
    this.stream!.send(JSON.stringify({ type: 'ceremony_status', request_id: id, state }));
  }
}

const go = (page: Page) => page.getByRole('button', { name: /in the browser$|browser again$/ });
const refusal = (page: Page) => page.locator('[data-ceremony-refusal]');

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const size = page.viewportSize()!;
  for (const [label, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.screenshot({ path: `${SHOTS}/${name}-${label}-${theme}.png`, animations: 'disabled' });
    }
  }
  await page.setViewportSize(size);
}

test('web: opens the registered page in its own tab and ends on Flow’s word, over the same page', async ({ page }) => {
  const fort = new Fort(page);
  await fort.open();
  await fort.waitForRemote('general').catch(() => {});
  const before = await page.evaluate(() => { const el = document.querySelector('.synthetic-remote'); (window as any).__remoteBefore = el; return Boolean(el); });
  expect(before).toBe(true);
  await fort.handOff();
  await shot(page, '1-pending');
  const popup = page.waitForEvent('popup');
  await go(page).click();
  const tab = await popup;
  await tab.waitForURL(PAGE);
  expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, '']);
  await expect(page.getByText('Finish in the browser')).toBeVisible();

  // A frame that says READY, and one about another ceremony, prove nothing.
  await expect.poll(() => Boolean(fort.stream)).toBe(true);
  const reads = fort.reads;
  fort.wake();
  await expect.poll(() => fort.reads).toBeGreaterThan(reads);
  await expect(fort.at('PENDING')).toBeVisible();

  fort.state = CeremonyState.IN_PROGRESS;
  fort.wake('cer_1', 'CEREMONY_STATE_IN_PROGRESS');
  await expect(fort.at('IN_PROGRESS')).toBeVisible();
  await expect(go(page)).toHaveCount(0);
  fort.state = CeremonyState.READY;
  fort.wake();
  await expect(fort.at('READY')).toBeVisible();
  await shot(page, '2-ready');
  expect(await page.evaluate(() => (window as any).__result)).toEqual({ request_id: 'cer_1', state: 'CEREMONY_STATE_READY' });
  await page.locator('.ceremony-dialog void-dialog-actions void-button', { hasText: 'Close' }).click();
  await expect(page.locator('[data-ceremony]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__remoteBefore === document.querySelector('.synthetic-remote'))).toBe(true);
});

test('refuses changed registrations, unsafe origins and substituted targets', async ({ page }) => {
  const fort = new Fort(page);
  await fort.open();
  await fort.handOff();
  const refused = async (text: string) => {
    await go(page).click();
    await expect(refusal(page)).toContainText(text);
    await expect.poll(() => page.context().pages().length).toBe(1);
  };
  const good = fort.origin;
  fort.origin = { ...good, revision: '8' };
  await refused('has changed since');
  await shot(page, '3-stale');
  fort.origin = { ...good, origin: 'http://keys.fort.example' };
  await refused('isn’t safe');
  fort.origin = { ...good, origin: 'https://evil.example' };
  await refused('isn’t safe');
  fort.origin = good;
  await fort.handOff({ ...HANDOFF, ceremony_origin_id: 'other' });
  await refused('doesn’t match');
});

test('refuses without PRF, and shows how a ceremony failed', async ({ page }) => {
  const fort = new Fort(page);
  await fort.open();
  await fort.handOff();
  await page.evaluate(() => { (window as any).__caps = { 'extension:prf': false }; });
  await go(page).click();
  await expect(refusal(page)).toContainText('WebAuthn PRF');
  await expect.poll(() => page.context().pages().length).toBe(1);

  fort.state = CeremonyState.FAILED;
  fort.errorCode = CeremonyErrorCode.WRONG_KEY;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(fort.at('FAILED')).toBeVisible();
  await expect(page.locator('[data-ceremony-error]')).toContainText('different hardware key');
  await shot(page, '4-failed');

  // An end is an end: a later answer can't take it back.
  fort.state = CeremonyState.PENDING;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(fort.at('FAILED')).toBeVisible();
});

test('finds the same request again after the app was ended', async ({ page }) => {
  const fort = new Fort(page);
  await fort.open();
  await fort.handOff();
  fort.state = CeremonyState.READY;
  await page.reload();
  await fort.waitForShell();
  await expect(fort.at('READY')).toBeVisible();
  await page.locator('.ceremony-dialog void-dialog-actions void-button', { hasText: 'Close' }).click();
  await page.reload();
  await fort.waitForShell();
  await expect(page.locator('.synthetic-remote')).toBeVisible();
  await expect(page.locator('[data-ceremony]')).toHaveCount(0);
});

test('desktop: a link back opens the request without leaving the page, and proves nothing', async ({ page }) => {
  const fort = new Fort(page, 'desktop');
  await fort.open();
  await expect(page.locator('.synthetic-remote')).toBeVisible();
  await fort.openRoute('/ceremonies/cer_1');
  await expect(fort.at('PENDING')).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(CHAT_PATH);
  await go(page).click();
  await expect.poll(() => page.evaluate(() =>
    (window as any).__host.calls.find((c: any) => c.cmd === 'open_external_url')?.args.url)).toBe(PAGE);

  fort.down = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(refusal(page)).toContainText('can’t be reached');
  await expect(fort.at('PENDING')).toBeVisible();
  fort.down = false;
  fort.state = CeremonyState.UNKNOWN_OUTCOME;
  fort.errorCode = CeremonyErrorCode.UNKNOWN_OUTCOME;
  await fort.openRoute('/ceremonies/cer_1');
  await expect(fort.at('UNKNOWN_OUTCOME')).toBeVisible();
  await expect(refusal(page)).toHaveCount(0);
  await expect(go(page)).toHaveCount(0);
});

test('an address opens the request over the fort’s first app', async ({ page }) => {
  const fort = new Fort(page);
  await fort.open(`/forts/${FORT}/ceremonies/cer_1`);
  await expect(fort.at('PENDING')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${CHAT_PATH}$`));
});
