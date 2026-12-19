import { afterEach, describe, expect, it } from 'vitest';
import {
  clearServiceBadges,
  formatBadgeCount,
  replaceServiceBadges,
  serviceBadge,
  serviceBadges,
  setServiceBadge,
  totalServiceBadges,
} from './service-badges';
import { handleShellWsMessage } from './services';
import { markAllRead, unreadCount } from './notifications';

describe('service badges store', () => {
  afterEach(() => clearServiceBadges());

  it('sets, clears and ignores invalid counts', () => {
    setServiceBadge('flow', 3);
    expect(serviceBadge('flow')).toBe(3);
    setServiceBadge('flow', 0);
    expect(serviceBadge('flow')).toBe(0);
    expect(serviceBadges()).toEqual({});
    setServiceBadge('flow', 2);
    setServiceBadge('flow', -1);
    expect(serviceBadge('flow')).toBe(0);
    setServiceBadge('', 4);
    setServiceBadge(42, 4);
    expect(serviceBadges()).toEqual({});
  });

  it('hydrates the whole map, dropping zero and malformed entries', () => {
    setServiceBadge('old', 9);
    replaceServiceBadges({ flow: 3, hive: 0, bad: 'x', neg: -2, frac: 1.5, combine: 120 });
    expect(serviceBadges()).toEqual({ flow: 3, combine: 120 });
    replaceServiceBadges(null);
    expect(serviceBadges()).toEqual({});
  });

  it('sums only the given services and caps the label at 99+', () => {
    replaceServiceBadges({ flow: 3, hive: 2, hidden: 7 });
    expect(totalServiceBadges(['flow', 'hive', 'nexus'])).toBe(5);
    expect(formatBadgeCount(5)).toBe('5');
    expect(formatBadgeCount(99)).toBe('99');
    expect(formatBadgeCount(100)).toBe('99+');
  });

  it('applies service_badges / service_badge shell WS frames', () => {
    handleShellWsMessage('home', { type: 'service_badges', data: { flow: 3, hive: 1 } });
    expect(serviceBadges()).toEqual({ flow: 3, hive: 1 });
    handleShellWsMessage('home', { type: 'service_badge', data: { service: 'hive', count: 0 } });
    handleShellWsMessage('home', { type: 'service_badge', data: { service: 'flow', count: 4 } });
    expect(serviceBadges()).toEqual({ flow: 4 });
    handleShellWsMessage('home', { type: 'service_badge', data: null });
    expect(serviceBadges()).toEqual({ flow: 4 });
  });

  it('is independent of the bell: marking all read keeps the badges', () => {
    setServiceBadge('flow', 3);
    markAllRead();
    expect(unreadCount()).toBe(0);
    expect(serviceBadge('flow')).toBe(3);
  });
});
