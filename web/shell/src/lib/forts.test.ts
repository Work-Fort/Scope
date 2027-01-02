// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addFort, cancelWaitingFort, checkForts, confirmWaitingFort, fortInRoute, fortLabel, fortState, leave, loadForts,
  removeFort, requestFort, resetFortsForTests, routeInFort, showFort, waitingFort, withFort,
} from './forts';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

/** The app around the page: `answers` by command. */
const host = (answers: Record<string, (args: any) => unknown>) =>
  enterNative((command, args) => answers[command](args), { capabilities: Object.keys(answers) });

const went: string[] = [];
const { to } = leave;
beforeEach(() => {
  went.length = 0;
  leave.to = (href) => void went.push(href);
});
afterEach(() => {
  leave.to = to;
  leaveNative();
  history.replaceState(null, '', '/');
  resetFortsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Routes', () => {
  it('names the fort of a route, and forces a route into one', () => {
    expect(fortInRoute('/forts/a/chat?channel=1')).toBe('a');
    expect(fortInRoute('/forts/a')).toBe('a');
    expect(fortInRoute('/chat')).toBeNull();
    expect(routeInFort('/forts/b/chat?channel=1', 'a')).toBe('/forts/a/chat?channel=1');
    expect(routeInFort('chat', 'a')).toBe('/forts/a/chat');
  });

  it('names the shown fort in requests only where the app can switch', () => {
    expect(withFort('/api/notifications', 'a')).toBe('/api/notifications');
    host({ switch_fort: () => null });
    expect(withFort('/api/notifications?x=1', 'a')).toBe('/api/notifications?x=1&fort=a');
  });
});

describe('Opening another fort', () => {
  /** Loads the page at `address`, and returns what it carries the first and the second time. */
  const arrive = async (address: string): Promise<[string, string]> => {
    vi.resetModules();
    history.replaceState({ kept: 1 }, '', address);
    const page = await import('./forts');
    return [page.takeCarriedRoute(), page.takeCarriedRoute()];
  };

  it('is a new document that takes the route with it, once and only there', async () => {
    requestFort('b', '/chat?channel=1&seq=2#x', false);
    expect(went).toHaveLength(1);
    expect(new URL(went[0], 'http://x').pathname).toBe('/forts/b');
    expect(await arrive(went[0])).toEqual(['/forts/b/chat?channel=1&seq=2#x', '']);
    // A reload doesn't open it again.
    expect([location.pathname + location.search + location.hash, history.state]).toEqual(['/forts/b', { kept: 1 }]);

    requestFort('b', undefined, false);
    expect(went[1]).toBe('/forts/b');
    expect(await arrive(went[1])).toEqual(['', '']);
  });

  it('takes no route of another fort, and leaves the addresses of services alone', async () => {
    for (const bad of ['/forts/c/chat', 'https://elsewhere.example/forts/b', '//elsewhere.example', '']) {
      expect(await arrive(`/forts/b?open=${encodeURIComponent(bad)}`)).toEqual(['', '']);
      expect(location.search).toBe('');
    }
    expect(await arrive('/forts/b/chat?open=%2Fforts%2Fb%2Fx')).toEqual(['', '']);
    expect(location.search).toBe('?open=%2Fforts%2Fb%2Fx');
  });

  it('asks first when text would be lost', () => {
    requestFort('b', undefined, true);
    expect(went).toEqual([]);
    expect(waitingFort()?.fort).toBe('b');
    cancelWaitingFort();
    confirmWaitingFort();
    expect(went).toEqual([]);
    requestFort('b', undefined, true);
    confirmWaitingFort();
    expect(went).toEqual(['/forts/b']);
  });

  it('fails when the app no longer has the fort', async () => {
    host({ switch_fort: () => { throw 'this device has no such fort'; } });
    await expect(showFort('gone')).rejects.toBeDefined();
  });
});

describe('The list', () => {
  it('uses the labels', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([{ name: 'a', local: false, label: 'Team A' }])));
    expect(fortLabel('a')).toBe('a');
    await loadForts();
    expect(fortLabel('a')).toBe('Team A');
  });

  it('is not held up by a fort that never answers', async () => {
    vi.useFakeTimers();
    host({ check_fort: ({ fort }) => (fort === 'hangs' ? new Promise(() => {}) : { reachable: fort !== 'down' }) });
    const done = checkForts([{ name: 'hangs' }, { name: 'up' }, { name: 'out', signed_in: false }, { name: 'down' }] as any);
    await vi.advanceTimersByTimeAsync(10);
    expect(['hangs', 'up', 'out', 'down'].map(fortState)).toEqual(['checking', 'connected', 'signed_out', 'unreachable']);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(fortState('hangs')).toBe('unreachable');
    await done;
  });

  it('asks a thousand forts a few at a time', async () => {
    let now = 0;
    let most = 0;
    host({ check_fort: async () => {
      most = Math.max(most, ++now);
      await Promise.resolve();
      now -= 1;
      return { reachable: true };
    } });
    await checkForts(Array.from({ length: 1000 }, (_, i) => ({ name: `f${i}`, local: false })));
    expect(most).toBeLessThanOrEqual(6);
    expect(fortState('f999')).toBe('connected');
  });

  it('adds and removes through the app', async () => {
    const calls: unknown[] = [];
    host({
      add_fort: (args) => { calls.push(args); return { fort: 'new' }; },
      remove_fort: (args) => { calls.push(args); return { fort: 'a' }; },
    });
    expect(await addFort('New', 'new.example')).toBe('new');
    expect(await removeFort('new')).toBe('a');
    expect(calls).toEqual([{ name: 'New', url: 'new.example' }, { fort: 'new' }]);
  });
});
