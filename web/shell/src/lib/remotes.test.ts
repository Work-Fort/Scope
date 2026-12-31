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

const base = { label: '', route: '', enabled: true, connected: true, ui: true, from_pylon: true };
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

  it('never registers or loads the UI of a project-hosted service', async () => {
    const remotes = await load();
    const mf = await import('@module-federation/runtime');
    const hosted = { ...base, name: 'rt_1', project_id: 'prj_1' };
    // Nor on a local fort.
    for (const local of [false, true]) {
      remotes.registerNewRemotes('home', [hosted] as Services, local);
      await expect(remotes.loadServiceModule('rt_1')).rejects.toThrow('may not run in this page');
    }
    expect(mf.registerRemotes).not.toHaveBeenCalled();
    expect(mf.loadRemote).not.toHaveBeenCalled();
    expect(remotes.registeredRemoteEntries()).toEqual([]);
  });

  it('loads a service that Pylon does not list only on a local fort', async () => {
    const remotes = await load();
    const mf = await import('@module-federation/runtime');
    const probed = [{ ...base, name: 'flow', from_pylon: undefined }] as Services;
    remotes.registerNewRemotes('home', probed);
    await expect(remotes.loadServiceModule('flow')).rejects.toThrow('may not run in this page');
    expect(mf.registerRemotes).not.toHaveBeenCalled();
    remotes.registerNewRemotes('home', probed, true);
    await remotes.loadServiceModule('flow');
    expect(mf.loadRemote).toHaveBeenCalledWith('flow/index');
  });

  it('stops loading a name that a project took over, but not one it only shares', async () => {
    const remotes = await load();
    const mf = await import('@module-federation/runtime');
    const own = { ...base, name: 'flow' };
    const hosted = { ...base, name: 'flow', project_id: 'prj_1' };
    remotes.registerNewRemotes('home', [hosted, own] as Services);
    expect(mf.registerRemotes).toHaveBeenCalledTimes(1);
    await remotes.loadServiceModule('flow');
    remotes.registerNewRemotes('home', [hosted] as Services);
    await expect(remotes.loadServiceModule('flow')).rejects.toThrow('may not run in this page');
    expect(mf.loadRemote).toHaveBeenCalledTimes(1);
  });

  it('returns a loaded module synchronously, and only after its first async load', async () => {
    const remotes = await load();
    const mf = await import('@module-federation/runtime');
    remotes.registerNewRemotes('home', [{ ...base, name: 'flow' }, { ...base, name: 'hive' }] as Services);
    expect(remotes.loadedServiceModule('flow')).toBeUndefined();

    const loading = remotes.loadServiceModule('flow');
    expect(loading).toBeInstanceOf(Promise);
    expect(remotes.loadedServiceModule('flow')).toBeUndefined();
    const mod = await loading;
    expect(mf.loadRemote).toHaveBeenCalledExactlyOnceWith('flow/index');

    expect(remotes.loadedServiceModule('flow')).toBe(mod);
    expect(remotes.loadedServiceModule('hive')).toBeUndefined();
    expect(mf.loadRemote).toHaveBeenCalledTimes(1);

    remotes.resetLoadedRemoteInfo();
    expect(remotes.loadedServiceModule('flow')).toBeUndefined();
  });

  it('does not keep a module that failed to load or lacks an export', async () => {
    const remotes = await load();
    const mf = await import('@module-federation/runtime');
    remotes.registerNewRemotes('home', [{ ...base, name: 'flow' }] as Services);
    vi.mocked(mf.loadRemote).mockRejectedValueOnce(new Error('offline'));
    await expect(remotes.loadServiceModule('flow')).rejects.toThrow('offline');
    expect(remotes.loadedServiceModule('flow')).toBeUndefined();
    vi.mocked(mf.loadRemote).mockResolvedValueOnce({ mount: () => {} });
    await expect(remotes.loadServiceModule('flow')).rejects.toThrow('must export');
    expect(remotes.loadedServiceModule('flow')).toBeUndefined();
  });

  it('never returns the loaded module of a service that became refused', async () => {
    const remotes = await load();
    const own = { ...base, name: 'flow' };
    remotes.registerNewRemotes('home', [own] as Services);
    const mod = await remotes.loadServiceModule('flow');
    remotes.registerNewRemotes('home', [{ ...own, project_id: 'prj_1' }] as Services);
    expect(remotes.loadedServiceModule('flow')).toBeUndefined();
    await expect(remotes.loadServiceModule('flow')).rejects.toThrow('may not run in this page');
    // Trusted again: the same code may run again.
    remotes.registerNewRemotes('home', [own] as Services);
    expect(remotes.loadedServiceModule('flow')).toBe(mod);
  });

  it('prefers ui_hash over version as the stamp', async () => {
    const { remoteStamp } = await load();
    expect(remoteStamp({ version: 'v1', ui_hash: ' h ' })).toBe('h');
    expect(remoteStamp({ version: 'v1', ui_hash: '' })).toBe('v1');
    expect(remoteStamp({})).toBeUndefined();
  });
});
