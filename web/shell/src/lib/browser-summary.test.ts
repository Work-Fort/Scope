// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserSummary } from './browser-summary';
import { setClockPreference } from './hour-cycle';
import type { BrowserAccess } from './mobile';
import { publishTimeZone } from './time-zone';

const access = (over: Partial<BrowserAccess> = {}): BrowserAccess => ({
  origins: ['https://shop.example', 'https://pay.example'], allow_any_origin: false, term: 'session', ...over,
});

describe('browserSummary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-31T12:00:00Z') });
    publishTimeZone({ timeZone: 'Etc/GMT+7', offsets: [{ fromUtcMs: 0, offsetMinutes: -420 }] });
    setClockPreference('h12');
  });
  afterEach(() => {
    vi.useRealTimers();
    publishTimeZone(undefined);
    setClockPreference('system');
  });

  it('names the websites and the term', () => {
    expect(browserSummary(access())).toBe('shop.example, pay.example. Until the browser closes.');
    expect(browserSummary(access({ origins: ['https://shop.example'], term: 'until_revoked' }))).toBe('shop.example. Until you remove it.');
    expect(browserSummary(access({ origins: [], allow_any_origin: true }))).toBe('Any website. Until the browser closes.');
    // Any website wins over a list, which the grant may still have.
    expect(browserSummary(access({ allow_any_origin: true, term: 'until_revoked' }))).toBe('Any website. Until you remove it.');
  });

  it('keeps an unusual scheme and port, and stays short for many websites', () => {
    expect(browserSummary(access({ origins: ['http://localhost:3000'] }))).toBe('http://localhost:3000. Until the browser closes.');
    const origins = Array.from({ length: 1000 }, (_, i) => `https://s${i}.example`);
    expect(browserSummary(access({ origins }))).toBe('s0.example, s1.example, s2.example and 997 more. Until the browser closes.');
  });

  it('writes the end in the host’s time zone, with the user’s clock and the year when it is far away', () => {
    const until = (expires_at: string) => browserSummary(access({ origins: [], allow_any_origin: true, term: 'until', expires_at })).replace(/\s/gu, ' ');
    expect(until('2027-02-01T01:30:00Z')).toBe('Any website. Until January 31, 6:30 PM.');
    expect(until('2036-02-01T01:30:00Z')).toBe('Any website. Until January 31, 2036, 6:30 PM.');
    // Not "December 31", which is today.
    expect(until('2028-01-01T01:30:00Z')).toBe('Any website. Until December 31, 2027, 6:30 PM.');
    setClockPreference('h23');
    expect(until('2027-02-01T01:30:00Z')).toBe('Any website. Until January 31, 18:30.');
  });
});
