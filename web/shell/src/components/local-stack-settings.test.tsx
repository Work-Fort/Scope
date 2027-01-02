import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { crowdedLines, plainWordButtons } from '../lib/settings-rules.fixture';
import { stackUpdates, upToDate } from '../lib/local-stack.fixture';

const desktop = vi.hoisted(() => ({
  getLocalStackUpdates: vi.fn(),
  applyLocalStackUpdates: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => true,
  getLocalStackUpdates: desktop.getLocalStackUpdates,
  applyLocalStackUpdates: desktop.applyLocalStackUpdates,
  listenHost: async () => () => {},
}));

const { default: LocalStackSettings } = await import('./local-stack-settings');
const store = await import('../stores/local-stack');
const { banners, removeBanner } = await import('../stores/banners');

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  flush();
};

describe('LocalStackSettings', () => {
  let dispose: (() => void) | undefined;
  let root: HTMLDivElement;

  const mount = async () => {
    root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <LocalStackSettings />, root);
    await settle();
  };
  const click = async (sel: string) => {
    root.querySelector(sel)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };

  beforeEach(() => {
    store.resetLocalStack();
    savedSettings.clear();
    desktop.getLocalStackUpdates.mockReset().mockResolvedValue(stackUpdates());
    desktop.applyLocalStackUpdates.mockReset();
  });

  afterEach(() => {
    dispose?.();
    root?.remove();
    for (const b of banners()) removeBanner(b.key);
  });

  it('borders every button with a word, and keeps a line at four controls or fewer', async () => {
    await mount();
    expect(document.querySelector('void-button')).not.toBeNull();
    expect(plainWordButtons(document)).toEqual([]);
    expect(crowdedLines(document)).toEqual([]);
  });

  it('lists every component with current and target versions', async () => {
    await mount();
    expect(desktop.getLocalStackUpdates).toHaveBeenCalledTimes(1);
    const rows = [...root.querySelectorAll('[data-local-stack-component]')];
    expect(rows.map((r) => r.getAttribute('data-local-stack-component'))).toEqual([
      'pylon', 'sharkfin', 'hive', 'flow', 'combine', 'adjutant-acp', 'adjutant-native', 'workfort-tools',
    ]);
    const hive = root.querySelector('[data-local-stack-component="hive"]')!;
    expect(hive.querySelector('[data-local-stack-version="current"]')!.textContent).toBe('v0.41.0');
    expect(hive.querySelector('[data-local-stack-version="target"]')!.textContent).toBe('v0.42.0');
    expect(hive.querySelector('[data-local-stack-badge]')!.textContent).toBe('Update');
    expect(hive.textContent).toContain('Service container · New version');
    const pylon = root.querySelector('[data-local-stack-component="pylon"]')!;
    expect(pylon.querySelector('[data-local-stack-version="target"]')).toBeNull();
    expect(pylon.querySelector('[data-local-stack-badge]')!.textContent).toBe('Up to date');
    // Same tag, new settings: one version, no arrow.
    const flow = root.querySelector('[data-local-stack-component="flow"]')!;
    expect(flow.querySelector('[data-local-stack-version="target"]')).toBeNull();
    expect(flow.textContent).toContain('New settings');
    expect(root.querySelector('[data-local-stack="status"]')!.textContent).toMatch(/^3 updates ready · checked /);
    expect((root.querySelector('[data-local-stack="apply"]') as HTMLElement & { disabled: boolean }).disabled).toBe(false);
    expect(root.querySelector('[data-local-stack-progress]')).toBeNull();
  });

  it('disables "Update containers" when everything is current', async () => {
    desktop.getLocalStackUpdates.mockResolvedValue(upToDate());
    await mount();
    expect((root.querySelector('[data-local-stack="apply"]') as HTMLElement & { disabled: boolean }).disabled).toBe(true);
    expect(root.querySelector('[data-local-stack="status"]')!.textContent).toMatch(/^Everything is up to date/);
  });

  it('asks about running agents, then shows per-step progress', async () => {
    await mount();
    desktop.applyLocalStackUpdates.mockResolvedValueOnce({
      status: 'needs_confirmation',
      updated: [],
      warnings: [],
      updates: stackUpdates({ active_workers: [{ name: 'workfort-adjutant-wi_1', work_item: 'wi_1', image: 'acp' }] }),
    });
    await click('[data-local-stack="apply"]');
    const alert = root.querySelector('[data-local-stack-confirm]')!;
    expect(alert.textContent).toContain('An agent is working');
    expect(alert.textContent).toContain('wi_1');

    let finish: (v: unknown) => void = () => {};
    desktop.applyLocalStackUpdates.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    await click('[data-local-stack="confirm"]');
    expect(desktop.applyLocalStackUpdates).toHaveBeenLastCalledWith(true);
    expect(root.querySelector('[data-local-stack-confirm]')).toBeNull();
    store.recordProgress({ step: 'pull', status: 'done', message: 'Images downloaded' });
    store.recordProgress({ step: 'recreate', status: 'running', message: 'Updating Hive' });
    await settle();
    const steps = [...root.querySelectorAll('[data-local-stack-step]')];
    expect(steps.map((s) => s.getAttribute('data-local-stack-step'))).toEqual([
      'check', 'workers', 'pull', 'tools', 'recreate', 'health', 'agents', 'prune',
    ]);
    expect(root.querySelector('[data-local-stack-step="pull"]')!.getAttribute('data-status')).toBe('done');
    expect(root.querySelector('[data-local-stack-step="recreate"] void-spinner')).not.toBeNull();
    expect(root.querySelector('[data-local-stack="status"]')!.textContent).toBe('Updating containers…');

    finish({ status: 'updated', updated: ['hive'], warnings: [], updates: upToDate() });
    await settle();
    expect(root.querySelector('[data-local-stack-component="hive"] [data-local-stack-badge]')!.textContent).toBe('Up to date');
  });

  it('"Wait" dismisses the question', async () => {
    await mount();
    desktop.applyLocalStackUpdates.mockResolvedValueOnce({
      status: 'needs_confirmation',
      updated: [],
      warnings: [],
      updates: stackUpdates({ active_workers: [{ name: 'a', work_item: null, image: 'acp' }, { name: 'b', work_item: null, image: 'acp' }] }),
    });
    await click('[data-local-stack="apply"]');
    expect(root.querySelector('[data-local-stack-confirm]')!.textContent).toContain('2 agents are working');
    await click('[data-local-stack="wait"]');
    expect(root.querySelector('[data-local-stack-confirm]')).toBeNull();
    expect(desktop.applyLocalStackUpdates).toHaveBeenCalledTimes(1);
  });
});
