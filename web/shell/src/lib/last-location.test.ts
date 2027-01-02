import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from './saved-settings.fixture';

const invoke = vi.fn();

import {
  LAST_LOCATION_STORAGE_KEY,
  clearFortLocation,
  getLastLocation,
  hydrateLastLocation,
  installLocationPersistence,
  parseLastLocation,
  recordLocation,
  resetLastLocationForTests,
  savedSubRoute,
  setLocationPersistenceEnabled,
  toShallowLocation,
} from './last-location';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

beforeEach(() => {
  savedSettings.clear();
  resetLastLocationForTests();
  invoke.mockReset();
});

afterEach(() => {
  leaveNative();
  window.history.replaceState(null, '', '/');
});

describe('toShallowLocation', () => {
  it('keeps the path, shallow query and hash sub-route', () => {
    expect(toShallowLocation('/forts/home/chat', '?channel=scope')).toEqual({ fort: 'home', subRoute: '/chat?channel=scope' });
    expect(toShallowLocation('/forts/home/chat', '?view=feed')).toEqual({ fort: 'home', subRoute: '/chat?view=feed' });
    expect(toShallowLocation('/forts/home/combine/repos/scope', '?tab=pulls')?.subRoute).toBe('/combine/repos/scope?tab=pulls');
    expect(toShallowLocation('/forts/home/nexus', '', '#/vms')?.subRoute).toBe('/nexus#/vms');
    expect(toShallowLocation('/forts/home/hive/agents/')?.subRoute).toBe('/hive/agents');
    expect(toShallowLocation('/forts/home/status')?.subRoute).toBe('/status');
  });

  it('strips one-shot jump params', () => {
    expect(toShallowLocation('/forts/home/chat', '?channel=ops&seq=4&message_id=9&messageId=3')?.subRoute).toBe('/chat?channel=ops');
    expect(toShallowLocation('/forts/home/apps', '?install=x')?.subRoute).toBe('/apps');
  });

  it('strips the seq of a chat permalink path', () => {
    expect(toShallowLocation('/forts/home/chat/c/ops/42')?.subRoute).toBe('/chat/c/ops');
    expect(toShallowLocation('/forts/home/chat/c/ops')?.subRoute).toBe('/chat/c/ops');
  });

  it('rejects the root, a bare fort and other paths', () => {
    expect(toShallowLocation('/')).toBeNull();
    expect(toShallowLocation('/forts/home')).toBeNull();
    expect(toShallowLocation('/forts/home/')).toBeNull();
    expect(toShallowLocation('/elsewhere/chat')).toBeNull();
  });
});

describe('parseLastLocation', () => {
  it('accepts a valid value (object or JSON) and re-sanitizes sub-routes', () => {
    const value = { version: 1, lastFort: 'home', perFort: { home: '/chat?channel=ops&seq=3', bad: 'chat', evil: '//x.com' } };
    expect(parseLastLocation(value)).toEqual({ version: 1, lastFort: 'home', perFort: { home: '/chat?channel=ops' } });
    expect(parseLastLocation(JSON.stringify(value))?.perFort).toEqual({ home: '/chat?channel=ops' });
  });

  it('rejects junk', () => {
    expect(parseLastLocation(null)).toBeNull();
    expect(parseLastLocation('{nope')).toBeNull();
    expect(parseLastLocation({ version: 2, lastFort: 'x', perFort: {} })).toBeNull();
    expect(parseLastLocation({ version: 1 })).toBeNull();
  });
});

describe('recordLocation', () => {
  it('stores per-fort shallow locations in the settings', () => {
    expect(recordLocation('/forts/home/chat', '?channel=ops&seq=1')).toBe(true);
    expect(recordLocation('/forts/work/hive')).toBe(true);
    const stored = JSON.parse(savedSettings.getItem(LAST_LOCATION_STORAGE_KEY)!);
    expect(stored).toMatchObject({ version: 1, lastFort: 'work', perFort: { home: '/chat?channel=ops', work: '/hive' } });
    expect(savedSubRoute('home')).toBe('/chat?channel=ops');
  });

  it('deduplicates and ignores non-shallow locations', () => {
    expect(recordLocation('/forts/home/chat', '?channel=ops')).toBe(true);
    expect(recordLocation('/forts/home/chat', '?channel=ops&seq=2')).toBe(false);
    expect(recordLocation('/forts/home')).toBe(false);
    expect(recordLocation('/')).toBe(false);
    expect(savedSubRoute('home')).toBe('/chat?channel=ops');
  });

  it('writes the crash-safe file in the desktop app', () => {
    enterNative(invoke);
    invoke.mockResolvedValue(undefined);
    recordLocation('/forts/home/flow');
    return vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('set_last_location', {
        location: expect.objectContaining({ version: 1, lastFort: 'home', perFort: { home: '/flow' } }),
      }),
    );
  });
});

describe('clearFortLocation', () => {
  it('forgets one fort', () => {
    recordLocation('/forts/work/hive');
    recordLocation('/forts/home/chat', '?channel=ops');
    clearFortLocation('home');
    expect(getLastLocation()).toMatchObject({ lastFort: '', perFort: { work: '/hive' } });
    resetLastLocationForTests();
    expect(savedSubRoute('home')).toBeNull();
    expect(savedSubRoute('work')).toBe('/hive');
  });
});

describe('hydrateLastLocation', () => {
  it('uses the settings on the web', async () => {
    savedSettings.setItem(
      LAST_LOCATION_STORAGE_KEY,
      JSON.stringify({ version: 1, lastFort: 'home', perFort: { home: '/hive' } }),
    );
    await hydrateLastLocation();
    expect(invoke).not.toHaveBeenCalled();
    expect(savedSubRoute('home')).toBe('/hive');
  });

  it('prefers the newer of the file and the settings in the desktop app', async () => {
    enterNative(invoke);
    savedSettings.setItem(
      LAST_LOCATION_STORAGE_KEY,
      JSON.stringify({ version: 1, lastFort: 'home', perFort: { home: '/hive' }, updatedAt: 1 }),
    );
    invoke.mockResolvedValue({ version: 1, lastFort: 'home', perFort: { home: '/chat?channel=ops' }, updatedAt: 2 });
    await hydrateLastLocation();
    expect(invoke).toHaveBeenCalledWith('get_last_location', undefined);
    expect(savedSubRoute('home')).toBe('/chat?channel=ops');
  });

  it('survives a lost write of the settings (crash) through the file', async () => {
    enterNative(invoke);
    invoke.mockResolvedValue({ version: 1, lastFort: 'home', perFort: { home: '/nexus#/vms' }, updatedAt: 5 });
    await hydrateLastLocation();
    expect(getLastLocation()?.lastFort).toBe('home');
    expect(savedSubRoute('home')).toBe('/nexus#/vms');
  });

  it('falls back to the settings when the file read hangs', async () => {
    enterNative(invoke);
    savedSettings.setItem(
      LAST_LOCATION_STORAGE_KEY,
      JSON.stringify({ version: 1, lastFort: 'home', perFort: { home: '/hive' } }),
    );
    invoke.mockReturnValue(new Promise(() => {}));
    await hydrateLastLocation(10);
    expect(savedSubRoute('home')).toBe('/hive');
  });
});

describe('installLocationPersistence', () => {
  it('records history changes only while enabled', () => {
    installLocationPersistence();
    window.history.pushState(null, '', '/forts/home/hive');
    expect(savedSubRoute('home')).toBeNull();

    setLocationPersistenceEnabled(true);
    // Enabling records the current location.
    expect(savedSubRoute('home')).toBe('/hive');
    window.history.replaceState({ keep: true }, '', '/forts/home/chat?channel=scope&seq=4');
    expect(window.history.state).toEqual({ keep: true });
    expect(window.location.search).toBe('?channel=scope&seq=4');
    expect(savedSubRoute('home')).toBe('/chat?channel=scope');

    setLocationPersistenceEnabled(false);
    window.history.pushState(null, '', '/forts/home/flow');
    expect(savedSubRoute('home')).toBe('/chat?channel=scope');
  });
});
