import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const entries = [
  '/forts/home/api/sharkfin/ui/remoteEntry.js?v=abc',
  '/forts/home/api/hive/ui/remoteEntry.js?v=1.2.3',
];

vi.mock('@module-federation/runtime', () => ({
  init: vi.fn(),
  registerRemotes: vi.fn(),
  loadRemote: vi.fn(),
}));

/** Fresh modules per test: the running flag and remote registry are module state. */
async function load() {
  vi.resetModules();
  const { registerNewRemotes } = await import('./remotes');
  const base = { label: '', route: '', enabled: true, connected: true, ui: true, from_pylon: true };
  registerNewRemotes('home', [
    { ...base, name: 'sharkfin', ui_hash: 'abc' },
    { ...base, name: 'hive', version: '1.2.3' },
    { ...base, name: 'headless', ui: false },
  ] as unknown as Parameters<typeof registerNewRemotes>[1]);
  return import('./force-refresh');
}

describe('forceRefresh', () => {
  let reload: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    vi.useFakeTimers();
    reload = vi.fn<() => void>();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('re-fetches the page and every remoteEntry past the cache, then reloads', async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => {
      expect(reload).not.toHaveBeenCalled();
      return Promise.resolve(new Response('ok'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { forceRefresh } = await load();

    await forceRefresh({ reload });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([window.location.href, ...entries]);
    for (const [, init] of fetchMock.mock.calls) expect(init?.cache).toBe('reload');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads when a fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) =>
      url === entries[0] ? Promise.reject(new TypeError('down')) : Promise.resolve(new Response('')),
    ));
    const { forceRefresh } = await load();
    await forceRefresh({ reload });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads after the timeout when a fetch hangs, and aborts it', async () => {
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url !== entries[1]) return Promise.resolve(new Response(''));
      signal = init?.signal;
      return new Promise<Response>(() => {});
    }));
    const { forceRefresh } = await load();
    void forceRefresh({ reload });

    await vi.advanceTimersByTimeAsync(2900);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(true);
  });

  it('ignores repeat calls while running, and allows a retry if the page stays', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('')));
    vi.stubGlobal('fetch', fetchMock);
    const { forceRefresh } = await load();

    await Promise.all([forceRefresh({ reload }), forceRefresh({ reload })]);
    await forceRefresh({ reload });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(5000);
    await forceRefresh({ reload });
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe('hasUnsavedWork', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  function addInput(value: string, width: number): void {
    const input = document.createElement('input');
    input.value = value;
    input.getBoundingClientRect = () => ({ width, height: width }) as DOMRect;
    document.body.append(input);
  }

  it('is true only for a busy marker or visible non-empty text', async () => {
    const { hasUnsavedWork } = await load();
    addInput('', 10);
    addInput('hidden', 0);
    // Typing recently without leaving text behind does not count.
    document.dispatchEvent(new Event('input'));
    expect(hasUnsavedWork()).toBe(false);

    addInput('draft', 10);
    expect(hasUnsavedWork()).toBe(true);

    document.body.innerHTML = '<div data-wf-busy="false"></div>';
    expect(hasUnsavedWork()).toBe(false);
    document.body.innerHTML = '<div data-wf-busy="true"></div>';
    expect(hasUnsavedWork()).toBe(true);
  });

  it('looks inside open shadow roots, but ignores open dialogs', async () => {
    const { hasUnsavedWork } = await load();
    const host = document.createElement('void-a2ui-surface');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<void-dialog open></void-dialog>';
    expect(hasUnsavedWork()).toBe(false);

    const input = document.createElement('input');
    input.getBoundingClientRect = () => ({ width: 10, height: 10 }) as DOMRect;
    input.value = 'draft';
    shadow.append(input);
    expect(hasUnsavedWork()).toBe(true);

    input.remove();
    shadow.innerHTML = '<span data-wf-busy="true"></span>';
    expect(hasUnsavedWork()).toBe(true);
  });
});

