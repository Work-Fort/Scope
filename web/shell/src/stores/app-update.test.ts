import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppUpdateState } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  listeners: new Map<string, (payload: unknown) => void>(),
  getAppUpdateState: vi.fn(),
  checkForAppUpdate: vi.fn(),
  dismissAppUpdate: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isTauriDesktop: () => desktop.isDesktop,
  isDesktopApp: () => desktop.isDesktop,
  getAppUpdateState: desktop.getAppUpdateState,
  checkForAppUpdate: desktop.checkForAppUpdate,
  dismissAppUpdate: desktop.dismissAppUpdate,
  listenTauri: async (event: string, handler: (payload: unknown) => void) => {
    desktop.listeners.set(event, handler);
    return () => desktop.listeners.delete(event);
  },
}));

const { APP_UPDATE_EVENT } = await import('../lib/mobile');
const store = await import('./app-update');
const { banners, dismissBanner, removeBanner } = await import('./banners');
const { onOpenSettingsRequest } = await import('./settings-request');

export function updateState(over: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    current_version: 'v0.45.0',
    platform: 'linux',
    latest: {
      version: 'v0.46.0',
      release_url: 'https://github.com/Work-Fort/Scope/releases/tag/v0.46.0',
      download_url: 'https://github.com/Work-Fort/Scope/releases/tag/v0.46.0',
      asset_name: null,
    },
    update_available: true,
    dismissed: false,
    dismissed_version: null,
    checking: false,
    last_checked_at: Date.UTC(2026, 11, 19, 14, 30),
    last_error: null,
    ...over,
  };
}

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};
const updateBanners = () => banners().filter((b) => b.key.startsWith('app-update:'));

describe('app update store', () => {
  let stop: () => void = () => {};

  beforeEach(() => {
    desktop.isDesktop = true;
    desktop.listeners.clear();
    desktop.getAppUpdateState.mockReset().mockResolvedValue(updateState());
    desktop.checkForAppUpdate.mockReset();
    desktop.dismissAppUpdate.mockReset();
  });

  afterEach(() => {
    stop();
    store.applyState(null);
    for (const b of banners()) removeBanner(b.key);
    // Also forgets this session's dismissals.
    removeBanner('app-update:v0.46.0');
  });

  it('shows a floating card for an available update', async () => {
    stop = store.startAppUpdates();
    await settle();
    expect(store.appUpdate()?.latest?.version).toBe('v0.46.0');
    const [card] = updateBanners();
    expect(card.key).toBe('app-update:v0.46.0');
    expect(card.variant).toBe('info');
    expect(card.source).toBe('system');
    expect(card.headline).toBe('WorkFort v0.46.0 is available');
    expect(card.details).toMatch(/You have v0\.45\.0/);
    expect(card.actionLabel).toBe('View update');
  });

  it('"View update" asks for Settings > About', async () => {
    stop = store.startAppUpdates();
    await settle();
    const opened = vi.fn();
    const off = onOpenSettingsRequest(opened);
    updateBanners()[0].onAction!();
    off();
    expect(opened).toHaveBeenCalledWith('about');
  });

  it('closing the card dismisses that version in Rust', async () => {
    desktop.dismissAppUpdate.mockResolvedValue(updateState({ dismissed: true, dismissed_version: 'v0.46.0' }));
    stop = store.startAppUpdates();
    await settle();
    dismissBanner('app-update:v0.46.0');
    await settle();
    expect(desktop.dismissAppUpdate).toHaveBeenCalledWith('v0.46.0');
    expect(updateBanners()).toHaveLength(0);
    expect(store.appUpdate()?.dismissed).toBe(true);
  });

  it('stays hidden for a dismissed version and returns for a newer one', async () => {
    desktop.getAppUpdateState.mockResolvedValue(updateState({ dismissed: true, dismissed_version: 'v0.46.0' }));
    stop = store.startAppUpdates();
    await settle();
    expect(updateBanners()).toHaveLength(0);

    const newer = updateState({ dismissed_version: 'v0.46.0' });
    newer.latest = { ...newer.latest!, version: 'v0.46.1' };
    desktop.listeners.get(APP_UPDATE_EVENT)!(newer);
    expect(updateBanners().map((b) => b.key)).toEqual(['app-update:v0.46.1']);
  });

  it('removes the card once up to date', async () => {
    stop = store.startAppUpdates();
    await settle();
    expect(updateBanners()).toHaveLength(1);
    desktop.listeners.get(APP_UPDATE_EVENT)!(updateState({ update_available: false, current_version: 'v0.46.0' }));
    expect(updateBanners()).toHaveLength(0);
  });

  it('checkNow shows checking and stays quiet when the check fails', async () => {
    stop = store.startAppUpdates();
    await settle();
    let resolve!: (s: AppUpdateState) => void;
    desktop.checkForAppUpdate.mockReturnValue(new Promise((r) => (resolve = r)));
    const pending = store.checkNow();
    expect(store.appUpdate()?.checking).toBe(true);
    resolve(updateState({ last_error: 'offline' }));
    await pending;
    expect(store.appUpdate()?.checking).toBe(false);
    expect(store.appUpdate()?.last_error).toBe('offline');

    desktop.checkForAppUpdate.mockRejectedValue(new Error('ipc'));
    await store.checkNow();
    expect(store.appUpdate()?.checking).toBe(false);
    expect(store.appUpdate()?.last_error).toBe('unavailable');
  });

  it('does nothing in the browser and on Android', async () => {
    desktop.isDesktop = false;
    stop = store.startAppUpdates();
    await settle();
    expect(desktop.getAppUpdateState).not.toHaveBeenCalled();
    expect(desktop.listeners.size).toBe(0);
    expect(store.appUpdate()).toBeNull();
  });
});
