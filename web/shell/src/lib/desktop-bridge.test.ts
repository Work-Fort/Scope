import { describe, expect, it } from 'vitest';
import { forwardOpenRoute, shouldShowNative, toShellNotification, toastRoute } from './desktop-bridge';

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

describe('toShellNotification', () => {
  it('keeps the urgency tier; an unknown one is active', () => {
    const urgency = (u: string) =>
      toShellNotification({ service: 's', title: 't', urgency: u, created_at: '' }, -1).urgency;
    expect(['passive', 'active', 'critical', 'later', ''].map(urgency)).toEqual([
      'passive', 'active', 'critical', 'active', 'passive',
    ]);
  });

  const base = { service: 'flow', title: 'Deploy', urgency: 'active' as const, created_at: '2026-12-18T10:00:00Z' };
  it('keeps a valid sound key and drops anything else', () => {
    expect(toShellNotification({ ...base, id: 3, sound: 'deploy' }, -1)).toMatchObject({ id: 3, sound: 'deploy' });
    expect(toShellNotification({ ...base, sound: 'Nope!' }, -1)).not.toHaveProperty('sound');
    expect(toShellNotification({ ...base, sound: null }, -2)).toMatchObject({ id: -2 });
  });
});
