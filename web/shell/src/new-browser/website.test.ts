// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { originOf, websiteLabel } from './website';

describe('originOf', () => {
  it.each([
    ['shop.example', 'https://shop.example'],
    ['  Shop.Example/cart?x=1#top ', 'https://shop.example'],
    ['https://shop.example:443', 'https://shop.example'],
    ['http://shop.example', 'http://shop.example'],
    ['shop.example:8443', 'https://shop.example:8443'],
    ['bücher.example', 'https://xn--bcher-kva.example'],
    ['localhost:3000', 'http://localhost:3000'],
    ['127.0.0.1:8080/x', 'http://127.0.0.1:8080'],
    ['https://localhost', 'https://localhost'],
    ['localhost.example', 'https://localhost.example'],
  ])('%s', (typed, origin) => expect(originOf(typed)).toBe(origin));

  it.each(['', '  ', 'two words', 'file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'https://me:pw@shop.example', 'me@shop.example', '*.example', 'https://'])(
    'refuses %j', (typed) => expect(originOf(typed)).toBeNull());
});

it('shows a scheme only when it is not https', () => {
  expect(['https://shop.example', 'http://shop.example', 'https://shop.example:8443'].map(websiteLabel)).toEqual([
    'shop.example', 'http://shop.example', 'shop.example:8443',
  ]);
});
