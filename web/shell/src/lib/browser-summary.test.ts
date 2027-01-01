// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { websites } from './browser-summary';
import type { BrowserAccess } from './mobile';

const access = (over: Partial<BrowserAccess> = {}): BrowserAccess => ({
  origins: ['https://shop.example', 'https://pay.example'], allow_any_origin: false, term: 'session', ...over,
});

describe('websites', () => {
  it('names them, and any website wins over a list', () => {
    expect(websites(access())).toBe('shop.example, pay.example');
    expect(websites(access({ allow_any_origin: true }))).toBe('Any website');
  });

  it('keeps an unusual scheme and port, and stays short for many websites', () => {
    expect(websites(access({ origins: ['http://localhost:3000'] }))).toBe('http://localhost:3000');
    const origins = Array.from({ length: 1000 }, (_, i) => `https://s${i}.example`);
    expect(websites(access({ origins }))).toBe('s0.example, s1.example, s2.example and 997 more');
  });
});
