// SPDX-License-Identifier: Apache-2.0
/**
 * Scope shares `@voidable/ui` as an eager Module Federation singleton, so the
 * micro-UIs (Flow's attachments: `<void-player lightbox-group
 * fullscreen="lightbox" media-session>`, `<void-image>`, `<void-file-chip>`)
 * use the custom elements the shell registered at boot. Guard that they are
 * defined, and that the player is the `@voidable/ui` 0.51.x one (its
 * `fullscreen` and `mediaSession` properties).
 */
import { expect, test } from '@playwright/test';
import { ShellHarness } from './harness';

test('shell boot registers the Voidable media elements micro-UIs rely on', async ({ page }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto('/');
  await h.waitForShell();

  const result = await page.evaluate(() => {
    const tags = ['void-player', 'void-image', 'void-file-chip', 'void-sidebar'];
    const defined = Object.fromEntries(tags.map((t) => [t, !!customElements.get(t)]));
    const player = document.createElement('void-player') as HTMLElement & {
      fullscreen?: string;
      mediaSession?: boolean;
    };
    player.setAttribute('fullscreen', 'lightbox');
    player.setAttribute('media-session', '');
    document.body.append(player);
    const props = { fullscreen: player.fullscreen, mediaSession: player.mediaSession };
    player.remove();
    const separatorRegistered = !!customElements.get('void-sidebar-separator');
    return { defined, props, separatorRegistered };
  });

  expect(result.defined).toEqual({ 'void-player': true, 'void-image': true, 'void-file-chip': true, 'void-sidebar': true });
  // `void-sidebar-separator` is CSS-only (nothing registers it): the shell's
  // sidebar relies on `void-sidebar` registering and the theme styling the separator.
  expect(result.separatorRegistered).toBe(false);
  expect(result.props).toEqual({ fullscreen: 'lightbox', mediaSession: true });
});
