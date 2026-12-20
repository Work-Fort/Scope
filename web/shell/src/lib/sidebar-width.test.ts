import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampSidebarWidth,
  parseSidebarWidth,
  readSidebarWidth,
  saveSidebarWidth,
  sidebarWidthFrom,
} from './sidebar-width';

afterEach(() => {
  delete (window as { __WORKFORT_PREFERENCES__?: unknown }).__WORKFORT_PREFERENCES__;
});

describe('sidebar width', () => {
  it('clamps to 180-480 and defaults to 240', () => {
    expect(clampSidebarWidth(100)).toBe(180);
    expect(clampSidebarWidth(900)).toBe(480);
    expect(clampSidebarWidth(312.4)).toBe(312);
    expect(clampSidebarWidth(NaN)).toBe(240);
  });

  it('parses px strings', () => {
    expect(parseSidebarWidth('312px')).toBe(312);
    expect(parseSidebarWidth('9999px')).toBe(480);
    expect(parseSidebarWidth('auto')).toBeUndefined();
    expect(parseSidebarWidth(undefined)).toBeUndefined();
  });

  it('reads per service', () => {
    const prefs = { sidebarWidths: { flow: 300, hive: 'bad' } };
    expect(sidebarWidthFrom(prefs, 'flow')).toBe(300);
    expect(sidebarWidthFrom(prefs, 'hive')).toBe(240);
    expect(sidebarWidthFrom(prefs, 'other')).toBe(240);
    expect(sidebarWidthFrom({}, 'flow')).toBe(240);
    expect(sidebarWidthFrom(null, undefined)).toBe(240);
  });

  it('reads and saves through the bridge', () => {
    const patch = vi.fn().mockResolvedValue(undefined);
    (window as any).__WORKFORT_PREFERENCES__ = {
      get: () => ({ sidebarWidths: { flow: 350 } }),
      patch,
      subscribe: () => () => {},
    };
    expect(readSidebarWidth('flow')).toBe(350);
    expect(saveSidebarWidth('flow', '600px')).toBe(480);
    expect(patch).toHaveBeenCalledWith('scope', { sidebarWidths: { flow: 480 } }, { immediate: true });
    expect(saveSidebarWidth(undefined, '300px')).toBeUndefined();
  });

  it('is safe without the bridge', () => {
    expect(readSidebarWidth('flow')).toBe(240);
    expect(saveSidebarWidth('flow', '300px')).toBe(300);
  });
});
