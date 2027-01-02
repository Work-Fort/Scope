// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyFortIcon, checkFortIcon, forgetFortIcon, fortIcon, fortIconUrl, iconSize, removeFortIcon, resetFortIconsForTests, saveFortIcon,
} from './fort-icon';
import { browserSignOut } from './browser-sign-in';
import { loadForts, resetFortsForTests } from './forts';
import { savedSettings } from './saved-settings.fixture';
import { handleShellWsMessage, startPolling, stopPolling } from '../stores/services';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const KEY = 'wf-fort-icon:home';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const answer = (handler: (url: string, init?: RequestInit) => Response) => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
/** What the next page knows before the fort answered. */
const reload = () => {
  resetFortIconsForTests();
  return fortIcon('home');
};

beforeEach(() => {
  savedSettings.clear();
  resetFortIconsForTests();
});
afterEach(() => {
  stopPolling();
  resetFortsForTests();
  vi.unstubAllGlobals();
});

describe('the icon of a fort', () => {
  it('takes the next larger picture, twice as large on a sharp display', () => {
    expect([72, 48, 40, 32, 24, 16].map((w) => iconSize(w, 1))).toEqual([128, 48, 48, 32, 24, 16]);
    expect([72, 48, 40, 32, 24, 16].map((w) => iconSize(w, 2))).toEqual([256, 128, 128, 64, 48, 32]);
    expect(iconSize(72, 20)).toBe(512);
  });

  it('remembers the version only, for this fort only, and not who may change it', () => {
    applyFortIcon('home', { sha256: A, sizes: SIZES, can_edit: true });
    expect(fortIcon('home')).toEqual({ version: A, canEdit: true });
    expect(fortIconUrl('home', 24)).toBe(`/forts/home/api/fort-icon?size=24&v=${A}`);
    expect(savedSettings.getItem(KEY)).toBe(A);
    expect(fortIcon('other').version).toBe('');
    expect(reload()).toEqual({ version: A, canEdit: false });
  });

  it('can be added when there is none', () => {
    applyFortIcon('home', { can_edit: true });
    expect(fortIcon('home')).toEqual({ version: '', canEdit: true });
    expect(fortIconUrl('home', 24)).toBe('');
  });

  it('stays while the fort says nothing about it, and ignores nonsense', () => {
    applyFortIcon('home', { sha256: A, sizes: SIZES });
    for (const raw of [undefined, null, 'x', { sha256: 7 }]) applyFortIcon('home', raw);
    expect(fortIcon('home').version).toBe(A);
    applyFortIcon('home', { sha256: '../../evil', sizes: SIZES });
    expect(fortIcon('home').version).toBe('');
    savedSettings.setItem(KEY, '&size=1');
    expect(reload().version).toBe('');
  });

  it('changes at once when the fort pushes another one', () => {
    applyFortIcon('home', { sha256: A, sizes: SIZES, can_edit: true });
    handleShellWsMessage('home', { type: 'services_changed', data: [], fort_wide: true, fort_icon: { sha256: B, sizes: SIZES } });
    expect(fortIcon('home')).toEqual({ version: B, canEdit: true });
    handleShellWsMessage('home', { type: 'services_changed', data: [], fort_wide: true });
    expect(fortIcon('home').version).toBe(B);
    handleShellWsMessage('home', { type: 'fort_icon.updated', data: { sha256: A, sizes: SIZES } });
    expect(fortIcon('home').version).toBe(A);
    handleShellWsMessage('home', { type: 'services_changed', data: [], fort_wide: true, fort_icon: { sizes: [] } });
    expect(fortIcon('home')).toEqual({ version: '', canEdit: true });
    expect(savedSettings.getItem(KEY)).toBeNull();
  });

  it('is saved as it is sent, and removed', async () => {
    const fetch = answer((_url, init) => (init?.method === 'PUT' ? json({ sha256: B, sizes: SIZES, can_edit: true }) : new Response(null, { status: 204 })));
    const png = new Blob(['png']);
    await saveFortIcon('home', png);
    expect(fetch).toHaveBeenLastCalledWith('/forts/home/api/fort-icon', expect.objectContaining({ method: 'PUT', body: png }));
    expect(fortIcon('home')).toEqual({ version: B, canEdit: true });
    await removeFortIcon('home');
    expect(fortIcon('home')).toEqual({ version: '', canEdit: true });
    expect(reload().version).toBe('');
  });

  it.each([
    [400, "This file type doesn't work. Use PNG, JPEG or WebP."],
    [403, "You can't change the icon of this Fort."],
    [413, 'This picture is too large. Choose one under 2 MB.'],
    [502, 'The icon could not be saved. Try again.'],
  ])('says why a picture was refused (%i), and keeps the earlier one', async (status, text) => {
    applyFortIcon('home', { sha256: A, sizes: SIZES, can_edit: true });
    answer(() => json({ error: 'technical' }, status));
    await expect(saveFortIcon('home', new Blob(['x']))).rejects.toThrow(text);
    expect(fortIcon('home').version).toBe(A);
  });
});

/** The server's half is in go/scope/internal/server/fort_icon_test.go. */
describe('TestFortIconSessionIsolation', () => {
  beforeEach(() => applyFortIcon('home', { sha256: A, sizes: SIZES, can_edit: true }));
  const gone = () => {
    expect(fortIcon('home')).toEqual({ version: '', canEdit: false });
    expect(savedSettings.getItem(KEY)).toBeNull();
  };

  it.each([['the fort agrees', 204, null], ['the fort does not confirm it', 200, { signed_out: true, upstream_ended: false }]])(
    'nothing is left after a sign-out when %s', async (_name, status, body) => {
      answer(() => new Response(body && JSON.stringify(body), { status }));
      await browserSignOut('home');
      gone();
    });

  it('stays when the sign-out failed', async () => {
    answer(() => new Response(null, { status: 502 }));
    await expect(browserSignOut('home')).rejects.toThrow();
    expect(fortIcon('home').version).toBe(A);
  });

  it.each([401, 403, 404])('a refused picture (%i) is forgotten', async (status) => {
    const fetch = answer(() => new Response(null, { status }));
    await checkFortIcon('home');
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining(A), expect.objectContaining({ method: 'HEAD', cache: 'no-store' }));
    gone();
  });

  it.each([200, 502])('one that fails otherwise (%i) is asked for again next time', async (status) => {
    answer(() => new Response(null, { status }));
    await checkFortIcon('home');
    expect(reload().version).toBe(A);
  });

  it('is forgotten when the session has ended', async () => {
    answer((url) => (url.endsWith('/session') ? json({ authenticated: false }) : json({ fort: 'home', services: [], conflicts: [] })));
    startPolling('home');
    await vi.waitFor(gone);
  });

  it('is forgotten for a fort that the list has as signed out', async () => {
    applyFortIcon('work', { sha256: B, sizes: SIZES });
    answer(() => json([{ name: 'home', local: false, signed_in: false }, { name: 'work', local: false, signed_in: true }]));
    await loadForts();
    gone();
    expect(fortIcon('work').version).toBe(B);
  });

  it('another user of this browser starts without it', () => {
    forgetFortIcon('home');
    expect(reload().version).toBe('');
  });
});
