// SPDX-License-Identifier: Apache-2.0
import { expect, type Locator } from '@playwright/test';

/** The `value` attribute of the host and of its inner input, and the whole markup. */
const markup = (input: Locator) =>
  input.evaluate((host) => {
    const inner = (host.shadowRoot ?? host).querySelector('input')!;
    return {
      host: host.getAttribute('value'),
      inner: inner.getAttribute('value'),
      html: host.outerHTML + (host.shadowRoot?.innerHTML ?? ''),
    };
  });

/** Fails when a `void-input` has `secret` in its markup or any `value` attribute. */
export async function expectSecretNotInMarkup(input: Locator, secret: string) {
  const m = await markup(input);
  expect(m.host ?? '').toBe('');
  expect(m.inner ?? '').toBe('');
  expect(m.html).not.toContain(secret);
}
