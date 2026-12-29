// SPDX-License-Identifier: Apache-2.0
/**
 * Deep-link and micro-UI stability in a real browser (#workfort#1159,
 * #workfort-product#103): after a notification or deep link has been delivered,
 * live notifications, read receipts, `services_changed` pushes and service polls
 * must not remount the chat micro-UI, navigate, re-open the deep-linked channel,
 * or move its scroll position, focus or caret.
 */
import { expect, test } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness, type Mode, type Snapshot } from './harness';

const MODES: Mode[] = ['web', 'desktop'];

/** Fields that must not change while live traffic arrives. */
function stable(s: Snapshot) {
  const { mounts, unmounts, mockOpenChannel, mockDeepLink, openChannelEvents, deepLinkEvents, highlights } = s;
  return {
    mounts,
    unmounts,
    mockOpenChannel,
    mockDeepLink,
    openChannelEvents,
    deepLinkEvents,
    highlights,
    activeChannel: s.activeChannel,
    containerConnected: s.containerConnected,
    sameRemoteRoot: s.sameRemoteRoot,
    scrollTop: s.scrollTop,
    windowScrollY: s.windowScrollY,
    focus: s.focus,
    textareaSelection: s.textareaSelection,
    shadowSelection: s.shadowSelection,
    pathname: s.pathname,
    search: s.search,
    nav: s.nav,
  };
}

async function expectStableThroughBursts(h: ShellHarness, focus: 'composer' | 'shadow-input') {
  const before = await h.snapshot();
  expect(before.mounts).toBe(1);
  expect(before.unmounts).toBe(0);
  expect(before.activeChannel).toBe('B');
  expect(before.focus).toBe(focus);
  expect(before.containerConnected).toBe(true);

  await h.burst();

  const after = await h.snapshot();
  expect(stable(after)).toEqual(stable(before));
  await expect(h.page.locator('.synthetic-remote .highlighted')).toHaveCount(0);
}

for (const mode of MODES) {
  test.describe(`${mode}`, () => {
    let h: ShellHarness;

    test.beforeEach(async ({ page }) => {
      h = new ShellHarness(page, mode);
      await h.install();
    });

    test('A: notification lands on #A seq 95, then live traffic leaves channel B, scroll and caret alone', async ({ page }) => {
      await page.goto(`/forts/${FORT}/status`);
      await h.waitForShell();

      await h.openRoute('/chat?channel=A&seq=95');
      await h.waitForRemote('A');
      await expect(page.locator('.synthetic-remote #msg-95')).toHaveClass(/highlighted/);
      // Only the shallow channel is in the URL, never the one-shot seq.
      await expect.poll(() => page.evaluate(() => window.location.pathname + window.location.search)).toBe(`${CHAT_PATH}?channel=A`);

      const landed = await h.snapshot();
      expect(landed.mounts).toBe(1);
      expect(landed.openChannelEvents).toBe(1);
      expect(landed.deepLinkEvents).toBe(1);

      await h.prepareComposer('B');
      await expectStableThroughBursts(h, 'composer');
      await h.prepareShadowInput();
      await expectStableThroughBursts(h, 'shadow-input');

      const end = await h.snapshot();
      expect(end.openChannelEvents).toBe(1);
      expect(end.deepLinkEvents).toBe(1);
    });

    test('A: direct URL /chat?channel=A&seq=95 is consumed once, then live traffic causes no churn', async ({ page }) => {
      await page.goto(`${CHAT_PATH}?channel=A&seq=95`);
      await h.waitForShell();
      await h.waitForRemote('A');
      await expect(page.locator('.synthetic-remote #msg-95')).toHaveClass(/highlighted/);
      await expect.poll(() => page.evaluate(() => window.location.search)).toBe('?channel=A');
      expect(await page.evaluate(() => window.location.pathname)).toBe(CHAT_PATH);

      const landed = await h.snapshot();
      expect(landed.mounts).toBe(1);
      // Delivered through the mount `route`, not re-dispatched as events.
      expect(landed.openChannelEvents).toBe(0);
      expect(landed.deepLinkEvents).toBe(0);

      await h.prepareComposer('B');
      await expectStableThroughBursts(h, 'composer');
      await h.prepareShadowInput();
      await expectStableThroughBursts(h, 'shadow-input');
    });

    test('A: direct permalink /chat/c/A/95 is delivered once and leaves only the channel in the URL', async ({ page }) => {
      await page.goto(`${CHAT_PATH}/c/A/95`);
      await h.waitForShell();
      await h.waitForRemote('A');
      await expect(page.locator('.synthetic-remote #msg-95')).toHaveClass(/highlighted/);
      await expect.poll(() => page.evaluate(() => window.location.pathname + window.location.search)).toBe(`${CHAT_PATH}?channel=A`);

      await h.prepareComposer('B');
      await expectStableThroughBursts(h, 'composer');
    });

    test('B: stale ?channel=A&seq=95 written by replaceState is not replayed by live traffic', async ({ page }) => {
      await page.goto(CHAT_PATH);
      await h.waitForShell();
      await h.waitForRemote('general');
      await h.prepareComposer('B');

      await page.evaluate((path) => history.replaceState(history.state, '', `${path}?channel=A&seq=95`), CHAT_PATH);
      const stale = await h.snapshot();
      expect(stale.search).toBe('?channel=A&seq=95');
      expect(stale.openChannelEvents).toBe(0);

      await expectStableThroughBursts(h, 'composer');
      await h.prepareShadowInput();
      await expectStableThroughBursts(h, 'shadow-input');
    });

    test('B: open-route while window.location has stale replaceState params still cleans the URL', async ({ page }) => {
      await page.goto(CHAT_PATH);
      await h.waitForShell();
      await h.waitForRemote('general');
      await h.prepareComposer('B');

      await page.evaluate((path) => history.replaceState(history.state, '', `${path}?channel=A&seq=95`), CHAT_PATH);
      await h.openRoute('/chat?channel=C&seq=7');
      await h.waitForRemote('C');
      await expect(page.locator('.synthetic-remote #msg-7')).toHaveClass(/highlighted/);
      await expect.poll(() => page.evaluate(() => window.location.pathname + window.location.search)).toBe(`${CHAT_PATH}?channel=C`);

      const s = await h.snapshot();
      expect(s.mounts).toBe(1);
      expect(s.unmounts).toBe(0);
      expect(s.openChannelEvents).toBe(1);
      expect(s.deepLinkEvents).toBe(1);
      // Nothing re-opened the stale #A target.
      expect(s.activeChannel).toBe('C');

      // And live traffic afterwards does not bring anything back.
      await h.prepareComposer('B');
      await expectStableThroughBursts(h, 'composer');
    });
  });
}
