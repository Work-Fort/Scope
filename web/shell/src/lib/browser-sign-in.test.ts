import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserSignOut, fetchSignInMethods, readProblem, returnPath, startBrowserSignIn } from './browser-sign-in';

describe('browser sign-in', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('shows known problems only, once, and never the text in the address', () => {
    window.history.replaceState({ kept: 1 }, '', '/forts/one/chat?m=1&sign_in_error=declined#x');
    expect(readProblem()).toContain('You were not signed in');
    expect(window.location.href).toMatch(/\/forts\/one\/chat\?m=1#x$/);
    expect(window.history.state).toEqual({ kept: 1 });
    expect(readProblem()).toBe('');
    for (const code of ['Call+555-0100', 'constructor', '']) {
      window.history.replaceState(null, '', `/?sign_in_error=${code}`);
      expect(readProblem()).toContain("didn't accept the sign-in");
    }
  });

  it('comes back to the page it was started from', async () => {
    expect(returnPath({ pathname: '/a', search: '?q=x%20y', hash: '#h' })).toBe('/a?q=x%20y#h');
    window.history.replaceState(null, '', '/forts/one/chat?m=1');
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ auth_url: 'https://id.example/authorize?state=s' }));
    vi.stubGlobal('fetch', fetch);
    expect(await startBrowserSignIn('one')).toBe('https://id.example/authorize?state=s');
    expect(fetch.mock.calls[0][0]).toBe('/forts/one/api/sign-in/start');
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ return_to: '/forts/one/chat?m=1' });
  });

  it('tells a sign-out that failed from one that only the fort did not confirm', async () => {
    const answer = (r: () => Response) => vi.stubGlobal('fetch', async () => r());
    answer(() => new Response(null, { status: 204 }));
    expect(await browserSignOut('one')).toBe(true);
    answer(() => Response.json({ signed_out: true, upstream_ended: false }));
    expect(await browserSignOut('one')).toBe(false);
    for (const r of [() => new Response('no', { status: 403 }), () => new Response('', { status: 502 }), () => new Response('<html>'), () => Response.json({})]) {
      answer(r);
      await expect(browserSignOut('one')).rejects.toThrow();
    }
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('offline')));
    await expect(browserSignOut('one')).rejects.toThrow();
  });

  it('refuses an answer that is no web address, and errors', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ auth_url: 'javascript:alert(1)' }));
    await expect(startBrowserSignIn('one')).rejects.toThrow();
    vi.stubGlobal('fetch', async () => new Response('', { status: 502 }));
    await expect(startBrowserSignIn('one')).rejects.toThrow();
    await expect(fetchSignInMethods('one')).rejects.toThrow();
  });
});
