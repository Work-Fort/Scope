// SPDX-License-Identifier: Apache-2.0
/** The longest a busy page puts off the highlighter. */
const IDLE_TIMEOUT_MS = 2000;
/** For WebViews without `requestIdleCallback` (WebKit). */
const FALLBACK_DELAY_MS = 200;

/**
 * Loads the highlighter once the page is idle, so it doesn't slow down startup. It colours every
 * `<void-code>` and `<void-diff>` in the page, also those already there and those of hosted apps.
 * If it can't be loaded, code stays plain.
 */
export function loadHighlightWhenIdle(): void {
  const load = () => void import('./highlight').catch(() => {});
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(load, { timeout: IDLE_TIMEOUT_MS });
  else setTimeout(load, FALLBACK_DELAY_MS);
}
