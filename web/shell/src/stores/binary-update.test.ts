import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  listeners: new Map<string, (payload: unknown) => void>(),
  getBinaryUpdated: vi.fn(),
  restartWorkfort: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isTauriDesktop: () => desktop.isDesktop,
  isDesktopApp: () => desktop.isDesktop,
  getBinaryUpdated: desktop.getBinaryUpdated,
  restartWorkfort: desktop.restartWorkfort,
  listenTauri: async (event: string, handler: (payload: unknown) => void) => {
    desktop.listeners.set(event, handler);
    return () => desktop.listeners.delete(event);
  },
}));

const { BINARY_UPDATED_EVENT } = await import('../lib/mobile');
const { BINARY_UPDATED_BANNER, startBinaryUpdates } = await import('./binary-update');
const { dismissBanner, removeBanner, sortedBanners } = await import('./banners');
const { dismissToast, toasts } = await import('./toasts');

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};
const shown = () => sortedBanners().filter((b) => b.key === BINARY_UPDATED_BANNER);
const emit = (updated: boolean) => desktop.listeners.get(BINARY_UPDATED_EVENT)!(updated);

describe('binary update banner', () => {
  let stop: () => void = () => {};

  beforeEach(() => {
    desktop.isDesktop = true;
    desktop.listeners.clear();
    desktop.getBinaryUpdated.mockReset().mockResolvedValue(false);
    desktop.restartWorkfort.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    stop();
    // Also forgets the dismissal.
    removeBanner(BINARY_UPDATED_BANNER);
    for (const t of toasts()) dismissToast(t.id);
  });

  it('shows after a reload while an update waits', async () => {
    desktop.getBinaryUpdated.mockResolvedValue(true);
    stop = startBinaryUpdates();
    await settle();
    const [banner] = shown();
    expect(banner.headline).toBe('WorkFort was updated on disk. Restart to use the new version.');
    expect(banner.variant).toBe('info');
    expect(banner.actionLabel).toBe('Restart');
  });

  it('follows the event', async () => {
    stop = startBinaryUpdates();
    await settle();
    expect(shown()).toHaveLength(0);
    emit(true);
    expect(shown()).toHaveLength(1);
    emit(false);
    expect(shown()).toHaveLength(0);
  });

  it('keeps an event that came before the first answer', async () => {
    let answer: (updated: boolean) => void = () => {};
    desktop.getBinaryUpdated.mockReturnValue(new Promise<boolean>((r) => (answer = r)));
    stop = startBinaryUpdates();
    emit(true);
    answer(false);
    await settle();
    expect(shown()).toHaveLength(1);
  });

  it('stays away once dismissed', async () => {
    stop = startBinaryUpdates();
    await settle();
    emit(true);
    dismissBanner(BINARY_UPDATED_BANNER);
    emit(true);
    expect(shown()).toHaveLength(0);
    expect(desktop.restartWorkfort).not.toHaveBeenCalled();
  });

  it('Restart restarts WorkFort', async () => {
    stop = startBinaryUpdates();
    await settle();
    emit(true);
    shown()[0].onAction?.();
    await settle();
    expect(desktop.restartWorkfort).toHaveBeenCalledOnce();
    expect(toasts()).toHaveLength(0);
  });

  it('says so when the restart fails', async () => {
    desktop.restartWorkfort.mockRejectedValue('no update');
    stop = startBinaryUpdates();
    await settle();
    emit(true);
    shown()[0].onAction?.();
    await settle();
    expect(toasts().map((t) => t.variant)).toEqual(['error']);
    expect(toasts()[0].message).toMatch(/^WorkFort could not restart/);
  });

  it('does nothing outside the desktop app', async () => {
    desktop.isDesktop = false;
    stop = startBinaryUpdates();
    await settle();
    expect(desktop.getBinaryUpdated).not.toHaveBeenCalled();
    expect(desktop.listeners.size).toBe(0);
  });
});
