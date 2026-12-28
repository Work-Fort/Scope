import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { MediaDownload, MediaDownloads } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  /** The desktop or iOS app. */
  shows: true,
  listeners: new Map<string, (payload: unknown) => void>(),
  list: vi.fn(),
  cancel: vi.fn(),
  retry: vi.fn(),
  dismiss: vi.fn(),
  reveal: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isTauriDesktop: () => desktop.isDesktop,
  isDesktopApp: () => desktop.isDesktop,
  showsMediaDownloads: () => desktop.shows,
  listMediaDownloads: desktop.list,
  cancelMediaDownload: desktop.cancel,
  retryMediaDownload: desktop.retry,
  dismissMediaDownload: desktop.dismiss,
  revealMediaDownload: desktop.reveal,
  listenTauri: async (event: string, handler: (payload: unknown) => void) => {
    desktop.listeners.set(event, handler);
    return () => desktop.listeners.delete(event);
  },
}));

const { MEDIA_DOWNLOAD_EVENT } = await import('../lib/mobile');
const store = await import('../stores/downloads');
const { toasts, dismissToast } = await import('../stores/toasts');
const { default: DownloadIndicator } = await import('./download-indicator');

const download = (id: number, over: Partial<MediaDownload> = {}): MediaDownload => ({
  id, name: `file-${id}.zip`, state: 'running', downloaded: 142_000_000, total: 424_000_000,
  bytes_per_sec: 18_400_000, path: null, reason: null, retryable: false, ...over,
});
const finished = (id: number) =>
  download(id, { state: 'finished', bytes_per_sec: null, path: `/home/me/Downloads/file-${id}.zip` });
const failed = (id: number, retryable: boolean) =>
  download(id, { state: 'failed', bytes_per_sec: null, reason: retryable ? 'Network error' : 'Link expired', retryable });

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  flush();
};
const emit = (revision: number, ...downloads: MediaDownload[]) => {
  desktop.listeners.get(MEDIA_DOWNLOAD_EVENT)!({ revision, downloads } satisfies MediaDownloads);
  flush();
};

describe('download indicator', () => {
  let root: HTMLElement;
  let stop: () => void = () => {};
  let dispose: () => void = () => {};

  beforeEach(() => {
    desktop.isDesktop = true;
    desktop.shows = true;
    desktop.listeners.clear();
    desktop.list.mockReset().mockResolvedValue({ revision: 0, downloads: [] });
    for (const f of [desktop.cancel, desktop.retry, desktop.dismiss]) f.mockReset().mockResolvedValue(true);
    desktop.reveal.mockReset().mockResolvedValue(undefined);
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop();
    dispose();
    root.remove();
    store.resetDownloads();
    for (const t of toasts()) dismissToast(t.id);
  });

  const mount = async () => {
    dispose = render(() => <DownloadIndicator />, root);
    stop = store.startDownloads();
    await settle();
  };
  const items = () => [...root.querySelectorAll('.download-item')];
  const buttons = (el: Element) => [...el.querySelectorAll('void-button')].map((b) => b.textContent!.trim());
  const status = (el: Element) => el.querySelector('.download-item__status')!.textContent;
  const press = (el: Element, label: string) => {
    [...el.querySelectorAll('void-button')]
      .find((b) => b.textContent!.trim() === label)!
      .dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
  };
  const trigger = () => root.querySelector('.download-indicator');

  it('renders nothing without downloads, and in the browser or on Android', async () => {
    await mount();
    expect(root.children).toHaveLength(0);
    stop();
    desktop.isDesktop = false;
    desktop.shows = false;
    desktop.listeners.clear();
    desktop.list.mockClear();
    stop = store.startDownloads();
    expect(desktop.listeners.size).toBe(0);
    expect(desktop.list).not.toHaveBeenCalled();
  });

  it('shows downloads that began before the shell loaded', async () => {
    desktop.list.mockResolvedValue({ revision: 5, downloads: [download(1)] });
    await mount();
    expect(items()).toHaveLength(1);
  });

  it('keeps an event that is newer than the list', async () => {
    let answer: (list: MediaDownloads) => void = () => {};
    desktop.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await mount();
    emit(6, finished(1));
    answer({ revision: 5, downloads: [download(1)] });
    await settle();
    expect(status(items()[0])).toBe('Saved to Downloads');
  });

  it('shows progress, and the same row as it changes', async () => {
    await mount();
    emit(1, download(1, { name: null, downloaded: 0, total: null, bytes_per_sec: null }));
    const row = items()[0];
    const bar = () => row.querySelector('void-progress') as HTMLElement & { value: number; indeterminate: boolean };
    expect(row.querySelector('.download-item__name')!.textContent).toBe('Downloading file');
    expect(status(row)).toBe('Starting…');
    expect(bar().indeterminate).toBe(true);
    expect(trigger()!.getAttribute('aria-label')).toBe('Downloads (1 running)');

    emit(2, download(1));
    expect(items()[0]).toBe(row);
    expect(status(row)).toBe('33% • 142 MB / 424 MB • 18.4 MB/s');
    expect([bar().indeterminate, bar().value]).toEqual([false, 33]);
    expect(trigger()!.querySelector('void-badge')!.textContent).toBe('33%');
    expect(trigger()!.getAttribute('aria-label')).toBe('Downloads (1 running, 33%)');
    expect(buttons(row)).toEqual(['Cancel']);

    // Stalled: no speed.
    emit(3, download(1, { bytes_per_sec: null }));
    expect(status(row)).toBe('33% • 142 MB / 424 MB');
    press(row, 'Cancel');
    expect(desktop.cancel).toHaveBeenCalledWith(1);
  });

  it('offers what fits each state', async () => {
    await mount();
    emit(1, download(5, { state: 'cancelled' }), failed(4, false), failed(3, true), finished(2), download(1));
    expect(items().map(buttons)).toEqual([
      ['Dismiss'], ['Dismiss'], ['Retry', 'Dismiss'], ['Show in folder', 'Dismiss'], ['Cancel'],
    ]);
    expect(items().map(status).slice(0, 4)).toEqual([
      'Cancelled', 'Download failed: Link expired', 'Download failed: Network error', 'Saved to Downloads',
    ]);
    press(items()[2], 'Retry');
    press(items()[3], 'Show in folder');
    press(items()[0], 'Dismiss');
    expect(desktop.retry).toHaveBeenCalledWith(3);
    expect(desktop.reveal).toHaveBeenCalledWith(2);
    expect(desktop.dismiss).toHaveBeenCalledWith(5);
  });

  it('on iOS has everything but Show in folder', async () => {
    desktop.isDesktop = false;
    desktop.list.mockResolvedValue({ revision: 1, downloads: [failed(3, true), finished(2), download(1)] });
    await mount();
    expect(desktop.listeners.has(MEDIA_DOWNLOAD_EVENT)).toBe(true);
    expect(items().map(buttons)).toEqual([['Retry', 'Dismiss'], ['Dismiss'], ['Cancel']]);
    expect(status(items()[1])).toBe('Saved to Files');
    emit(2, finished(1));
    expect(items().map(status)).toEqual(['Saved to Files']);
  });

  it('clears everything but running downloads', async () => {
    await mount();
    emit(1, download(1));
    const header = () => root.querySelector('.downloads-dropdown__header')!;
    expect(buttons(header())).toEqual([]);
    emit(2, failed(3, true), finished(2), download(1));
    press(header(), 'Clear finished');
    expect(desktop.dismiss.mock.calls).toEqual([[3], [2]]);
    emit(3);
    expect(root.children).toHaveLength(0);
  });

  it('says why a file can’t be shown or a download retried', async () => {
    await mount();
    emit(1, failed(2, true), finished(1));
    expect(trigger()!.querySelector('void-badge')!.textContent).toBe('1');
    desktop.reveal.mockRejectedValue('The file was moved or deleted');
    press(items()[1], 'Show in folder');
    desktop.retry.mockResolvedValue(false);
    press(items()[0], 'Retry');
    await settle();
    expect(toasts().map((t) => t.message).sort()).toEqual([
      'The file was moved or deleted',
      'This download can’t be retried. Open the file’s link again.',
    ]);
  });
});
