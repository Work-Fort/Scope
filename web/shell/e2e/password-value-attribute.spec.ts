// SPDX-License-Identifier: Apache-2.0
/**
 * A secret in a `<void-input type="password">` stays a DOM property: neither
 * the element nor its inner `<input>` may have it in a `value` attribute, where
 * page markup, selectors and DOM snapshots expose it. `@voidable/ui` before
 * 0.66.2 copied the first value into the inner input's attribute.
 */
import { expect, test } from '@playwright/test';
import { ShellHarness } from './harness';
import { expectSecretNotInMarkup } from './secret-markup';

test('a password void-input keeps its initial and later values out of the markup', async ({ page }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto('/');
  await h.waitForShell();

  await page.evaluate(() => {
    const el = document.createElement('void-input') as HTMLElement & { value: string };
    el.id = 'probe';
    el.setAttribute('type', 'password');
    el.value = 'first-secret';
    document.body.append(el);
  });
  const probe = page.locator('#probe');
  await expect(probe.locator('input')).toHaveValue('first-secret');
  await expectSecretNotInMarkup(probe, 'first-secret');

  await probe.evaluate((el) => {
    (el as HTMLElement & { value: string }).value = 'second-secret';
  });
  await expect(probe.locator('input')).toHaveValue('second-secret');
  await expectSecretNotInMarkup(probe, 'second-secret');
});
