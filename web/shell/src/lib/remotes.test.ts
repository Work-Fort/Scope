import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, createEffect, flush } from 'solid-js';

vi.mock('@module-federation/runtime', () => ({
  init: vi.fn(),
  registerRemotes: vi.fn(),
  loadRemote: vi.fn(() =>
    Promise.resolve({ mount: () => {}, unmount: () => {}, manifest: { name: 'x', label: 'X', route: '/x', display: 'nav' } }),
  ),
}));
vi.mock('./hour-cycle', () => ({ hourCycleReady: () => Promise.resolve() }));
vi.mock('./time-zone', () => ({ timeZoneReady: () => Promise.resolve() }));

const base = { label: '', route: '', enabled: true, connected: true, ui: true };
type Services = Parameters<typeof import('./remotes').registerNewRemotes>[1];

/** Fresh module per test: the registry is module state. */
async function load() {
  vi.resetModules();
  return import('./remotes');
}

describe('loaded remote tracking', () => {
  afterEach(() => vi.clearAllMocks());

  it('snapshots the registered version and hash when a remote loads', async () => {
    const remotes = await load();
    remotes.registerNewRemotes('home', [
      { ...base, name: 'sharkfin', version: 'v0.83.0', ui_hash: 'abc123' },
      { ...base, name: 'hive', version: 'v1.2.3' },
    ] as Services);
    expect(remotes.loadedRemoteInfo('sharkfin')).toBeUndefined();
    expect(remotes.isRemoteLoaded('sharkfin')).toBe(false);

    await remotes.loadServiceModule('sharkfin');
    expect(remotes.isRemoteLoaded('sharkfin')).toBe(true);
    expect(remotes.loadedRemoteInfo('sharkfin')).toEqual({
      entry: '/forts/home/api/sharkfin/ui/remoteEntry.js?v=abc123',
      version: 'v0.83.0',
      ui_hash: 'abc123',
    });
    expect(remotes.loadedRemoteInfo('hive')).toBeUndefined();
    expect(remotes.registeredRemoteEntries()).toEqual([
      '/forts/home/api/sharkfin/ui/remoteEntry.js?v=abc123',
      '/forts/home/api/hive/ui/remoteEntry.js?v=v1.2.3',
    ]);
  });

  it('keeps the loaded build when the service advertises a newer one', async () => {
    const remotes = await load();
    remotes.registerNewRemotes('home', [{ ...base, name: 'sharkfin', ui_hash: 'old' }] as Services);
    await remotes.loadServiceModule('sharkfin');
    remotes.registerNewRemotes('home', [{ ...base, name: 'sharkfin', ui_hash: 'new' }] as Services);
    await remotes.loadServiceModule('sharkfin');
    expect(remotes.remoteStamp(remotes.loadedRemoteInfo('sharkfin')!)).toBe('old');
  });

  it('updates the registered build of a remote that has not loaded yet', async () => {
    const remotes = await load();
    remotes.registerNewRemotes('home', [{ ...base, name: 'sharkfin', ui_hash: 'old' }] as Services);
    remotes.registerNewRemotes('home', [{ ...base, name: 'sharkfin', ui_hash: 'new' }] as Services);
    await remotes.loadServiceModule('sharkfin');
    expect(remotes.loadedRemoteInfo('sharkfin')?.ui_hash).toBe('new');
  });

  it('is reactive and can be reset', async () => {
    const remotes = await load();
    remotes.registerNewRemotes('home', [{ ...base, name: 'sharkfin', version: 'v1' }] as Services);
    const seen: Array<string | undefined> = [];
    const dispose = createRoot((d) => {
      createEffect(
        () => remotes.loadedRemoteInfo('sharkfin')?.version,
        (v) => void seen.push(v),
      );
      return d;
    });
    flush();
    await remotes.loadServiceModule('sharkfin');
    flush();
    remotes.resetLoadedRemoteInfo();
    flush();
    expect(seen).toEqual([undefined, 'v1', undefined]);
    dispose();
  });

  it('prefers ui_hash over version as the stamp', async () => {
    const { remoteStamp } = await load();
    expect(remoteStamp({ version: 'v1', ui_hash: ' h ' })).toBe('h');
    expect(remoteStamp({ version: 'v1', ui_hash: '' })).toBe('v1');
    expect(remoteStamp({})).toBeUndefined();
  });
});
