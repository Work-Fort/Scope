import { describe, expect, it } from 'vitest';
import { forwardOpenRoute, shouldShowNative, toastRoute } from './desktop-bridge';

describe('toastRoute', () => {
  it('uses the payload route unchanged', () => {
    const route = '/chat?channel=3f1c0e9a-1b2c-4d5e-8f90-123456789abc&seq=42';
    expect(toastRoute({ route, channel: 'ignored' })).toBe(route);
  });

  it('falls back to the channel, then to nothing', () => {
    expect(toastRoute({ route: null, channel: 'ops' })).toBe('/chat?channel=ops');
    expect(toastRoute({ route: null, channel: null })).toBeNull();
  });
});

describe('forwardOpenRoute', () => {
  it('re-dispatches a clicked toast route as workfort:open-route', () => {
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-route', listener);
    forwardOpenRoute('/chat?channel=ops&seq=3');
    forwardOpenRoute('chat');
    forwardOpenRoute(null);
    window.removeEventListener('workfort:open-route', listener);
    expect(seen).toEqual(['/chat?channel=ops&seq=3']);
  });
});

describe('shouldShowNative', () => {
  it('keeps mute/quiet-hours and focus gating', () => {
    expect(shouldShowNative({ suppressed: true, focused: false, hidden: true })).toBe(false);
    expect(shouldShowNative({ suppressed: false, focused: true, hidden: false })).toBe(false);
    expect(shouldShowNative({ suppressed: false, focused: false, hidden: false })).toBe(true);
    expect(shouldShowNative({ suppressed: false, focused: true, hidden: true })).toBe(true);
  });
});
