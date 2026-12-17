import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchFortTheme } from './api';

function stubFetch(impl: (url: string) => Promise<Response>) {
  const fn = vi.fn(impl);
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('fetchFortTheme', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns the stored JSON as-is on 200', async () => {
    const fetch = stubFetch(async () => Response.json({ theme: 'dune', knobs: { 'accent-hue': 30 } }));
    await expect(fetchFortTheme('home')).resolves.toEqual({ theme: 'dune', knobs: { 'accent-hue': 30 } });
    expect(fetch).toHaveBeenCalledWith('/forts/home/api/theme');
  });

  it('is null when no theme is set (204)', async () => {
    stubFetch(async () => new Response(null, { status: 204 }));
    await expect(fetchFortTheme('home')).resolves.toBeNull();
  });

  it('is null for an older Pylon without the route (404)', async () => {
    stubFetch(async () => new Response('not found', { status: 404 }));
    await expect(fetchFortTheme('home')).resolves.toBeNull();
  });

  it('is null on server errors, bad JSON and network failures', async () => {
    stubFetch(async () => new Response('boom', { status: 502 }));
    await expect(fetchFortTheme('home')).resolves.toBeNull();
    stubFetch(async () => new Response('{not json', { status: 200 }));
    await expect(fetchFortTheme('home')).resolves.toBeNull();
    stubFetch(async () => {
      throw new TypeError('network down');
    });
    await expect(fetchFortTheme('home')).resolves.toBeNull();
  });
});
