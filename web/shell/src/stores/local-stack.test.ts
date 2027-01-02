import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { stackUpdates, upToDate } from '../lib/local-stack.fixture';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  listeners: new Map<string, (payload: unknown) => void>(),
  getLocalStackUpdates: vi.fn(),
  applyLocalStackUpdates: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => desktop.isDesktop,
  getLocalStackUpdates: desktop.getLocalStackUpdates,
  applyLocalStackUpdates: desktop.applyLocalStackUpdates,
  listenHost: async (event: string, handler: (payload: unknown) => void) => {
    desktop.listeners.set(event, handler);
    return () => desktop.listeners.delete(event);
  },
}));

const { LOCAL_UPDATE_PROGRESS_EVENT } = await import('../lib/mobile');
const store = await import('./local-stack');
const { banners, dismissBanner, removeBanner } = await import('./banners');
const { onOpenSettingsRequest } = await import('./settings-request');
const { toasts, dismissToast } = await import('./toasts');

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};
const cards = () => banners().filter((b) => b.key.startsWith('local-stack-update:'));

describe('local stack update store', () => {
  let stop: () => void = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    desktop.isDesktop = true;
    desktop.listeners.clear();
    desktop.getLocalStackUpdates.mockReset().mockResolvedValue(stackUpdates());
    desktop.applyLocalStackUpdates.mockReset();
    savedSettings.clear();
    store.resetLocalStack();
  });

  afterEach(() => {
    stop();
    for (const b of banners()) removeBanner(b.key);
    for (const t of toasts()) dismissToast(t.id);
    vi.useRealTimers();
  });

  it('checks after the startup delay and shows one system card', async () => {
    stop = store.startLocalStackUpdates(100);
    expect(desktop.getLocalStackUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(store.localStack().updates?.pending).toBe(true);
    expect(cards()).toHaveLength(1);
    const card = cards()[0];
    expect(card.key).toBe('local-stack-update:f00d');
    expect(card.source).toBe('system');
    expect(card.variant).toBe('info');
    expect(card.headline).toBe('3 Local WorkFort updates are ready');
    expect(card.details).toBe('Hive v0.41.0 → v0.42.0, Flow v0.59.0 (new build), Agent runtime (ACP) v0.58.0 → v0.59.0.');
    expect(card.actionLabel).toBe('Update containers');
  });

  it('does nothing outside the desktop app', async () => {
    desktop.isDesktop = false;
    stop = store.startLocalStackUpdates(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(desktop.getLocalStackUpdates).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
  });

  it('shows no card when up to date or not set up', async () => {
    desktop.getLocalStackUpdates.mockResolvedValue(upToDate());
    await store.refresh();
    expect(cards()).toHaveLength(0);
    desktop.getLocalStackUpdates.mockResolvedValue({ ...upToDate(), initialized: false, components: [] });
    await store.refresh();
    expect(cards()).toHaveLength(0);
  });

  it('remembers a dismissed set until the pending set changes', async () => {
    await store.refresh();
    dismissBanner(cards()[0].key);
    expect(savedSettings.getItem('wf-local-stack-update-dismissed')).toBe('f00d');
    removeBanner('local-stack-update:f00d');
    await store.refresh();
    expect(cards()).toHaveLength(0);
    desktop.getLocalStackUpdates.mockResolvedValue(stackUpdates({ fingerprint: 'beef' }));
    await store.refresh();
    expect(cards().map((b) => b.key)).toEqual(['local-stack-update:beef']);
  });

  it('the card opens Settings › Local WorkFort and starts the update', async () => {
    await store.refresh();
    const opened: string[] = [];
    const off = onOpenSettingsRequest((tab) => opened.push(tab));
    desktop.applyLocalStackUpdates.mockResolvedValue({ status: 'updated', updated: ['hive'], warnings: [], updates: upToDate() });
    cards()[0].onAction?.();
    await settle();
    off();
    expect(opened).toEqual(['local']);
    expect(desktop.applyLocalStackUpdates).toHaveBeenCalledWith(false);
    expect(store.localStack().finished).toBe(true);
    expect(store.localStack().updates?.pending).toBe(false);
    expect(cards()).toHaveLength(0);
    expect(toasts().some((t) => t.variant === 'success' && t.message === 'Local WorkFort is up to date')).toBe(true);
  });

  it('records progress events by step', async () => {
    stop = store.startLocalStackUpdates(10_000);
    await settle();
    const emit = desktop.listeners.get(LOCAL_UPDATE_PROGRESS_EVENT)!;
    emit({ step: 'pull', status: 'running', message: 'Downloading ghcr.io/work-fort/hive:v0.42.0' });
    emit({ step: 'pull', status: 'done', message: 'Images downloaded' });
    emit({ step: 'recreate', service: 'hive', status: 'running', message: 'Updating Hive' });
    emit({ step: 'done', status: 'done', message: 'Local WorkFort is up to date' });
    expect(store.localStack().steps).toEqual({
      pull: { status: 'done', message: 'Images downloaded' },
      recreate: { status: 'running', message: 'Updating Hive' },
    });
  });

  it('asks before interrupting running agent workers', async () => {
    await store.refresh();
    const workers = [{ name: 'workfort-adjutant-wi_1', work_item: 'wi_1', image: 'acp' }];
    desktop.applyLocalStackUpdates.mockResolvedValueOnce({
      status: 'needs_confirmation',
      updated: [],
      warnings: [],
      updates: stackUpdates({ active_workers: workers }),
    });
    await store.applyUpdates();
    expect(store.localStack().confirm).toEqual(workers);
    expect(store.localStack().applying).toBe(false);
    // The question is open in Settings: no card meanwhile.
    expect(cards()).toHaveLength(0);

    desktop.applyLocalStackUpdates.mockResolvedValueOnce({ status: 'updated', updated: ['hive'], warnings: ['tools'], updates: upToDate() });
    await store.applyUpdates(true);
    expect(desktop.applyLocalStackUpdates).toHaveBeenLastCalledWith(true);
    expect(store.localStack().confirm).toBeNull();
    expect(store.localStack().warnings).toEqual(['tools']);
    expect(toasts().some((t) => t.variant === 'warning')).toBe(true);
  });

  it('"Wait" closes the question without updating', async () => {
    await store.refresh();
    desktop.applyLocalStackUpdates.mockResolvedValueOnce({
      status: 'needs_confirmation',
      updated: [],
      warnings: [],
      updates: stackUpdates({ active_workers: [{ name: 'w', work_item: null, image: 'acp' }] }),
    });
    await store.applyUpdates();
    expect(cards()).toHaveLength(0);
    store.cancelConfirm();
    expect(store.localStack().confirm).toBeNull();
    expect(cards()).toHaveLength(1);
    expect(desktop.applyLocalStackUpdates).toHaveBeenCalledTimes(1);
  });

  it('reports a failed run and keeps the card', async () => {
    await store.refresh();
    desktop.applyLocalStackUpdates.mockRejectedValue('hive did not become healthy');
    await store.applyUpdates();
    expect(store.localStack().error).toBe('hive did not become healthy');
    expect(cards()).toHaveLength(1);
    expect(toasts().some((t) => t.variant === 'error')).toBe(true);
  });

  it('formats versions and changes', () => {
    expect(store.versionText(null)).toBe('Not available');
    expect(store.versionText({ version: null, digest: 'sha256:2c51bad761e88cac4904' })).toBe('sha256:2c51bad7');
    const [, , hive] = stackUpdates().components;
    expect(store.changeText(hive)).toBe('Hive v0.41.0 → v0.42.0');
    expect(store.reasonText(hive)).toBe('New version');
    expect(store.changeText({ ...hive, current: null })).toBe('Hive v0.42.0');
    const many = stackUpdates({
      components: stackUpdates().components.map((c) => ({ ...c, pending: true })),
    });
    expect(store.bannerDetails(many)).toMatch(/, and 5 more\.$/);
  });
});
