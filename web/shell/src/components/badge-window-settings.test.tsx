import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import BadgeWindowSettings, { windowLabel, windowOptions } from './badge-window-settings';
import { clearAuthRequired, handleShellWsMessage } from '../stores/services';
import { toasts } from '../stores/toasts';

// The fort's name comes with polling, which this test does not start.
vi.mock('../stores/services', async (original) => ({
  ...(await original<typeof import('../stores/services')>()),
  fortName: () => 'home',
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const prefs = (within?: string) => json({ preferences: within === undefined ? {} : { badge_due_within: within } });

const setFlow = (connected: boolean, extra: unknown[] = []) => {
  handleShellWsMessage('home', {
    type: 'services_changed',
    data: [{ name: 'flow', label: 'Flow', connected, ui: true }, ...extra],
  });
  flush();
};

describe('windowOptions', () => {
  it('offers the presets, and a stored window that is not one of them', () => {
    expect(windowOptions(null)).toEqual([
      { value: 'any', label: 'Any time' },
      { value: '3600', label: '1 hour' },
      { value: '86400', label: '24 hours' },
      { value: '259200', label: '3 days' },
      { value: '604800', label: '1 week' },
    ]);
    expect(windowOptions(86400)).toHaveLength(5);
    expect(windowOptions(7200).at(-1)).toEqual({ value: '7200', label: '2 hours' });
  });

  it('names a window in its largest whole unit', () => {
    expect([0, 1.5, 60, 5400, 172800].map(windowLabel)).toEqual([
      'Only overdue', '1.5 seconds', '1 minute', '90 minutes', '2 days',
    ]);
  });
});

describe('BadgeWindowSettings', () => {
  let dispose: (() => void) | undefined;
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const realFetch = window.fetch;

  const select = () => document.querySelector('select') as HTMLSelectElement;
  const row = () => document.querySelector('[data-badge-window]');
  const mount = () => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <BadgeWindowSettings />, root);
    flush();
  };
  const choose = (value: string) => {
    select().value = value;
    select().dispatchEvent(new Event('change', { bubbles: true }));
    flush();
  };
  const patches = () =>
    fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)));

  beforeEach(() => {
    fetchMock.mockReset();
    window.fetch = fetchMock as unknown as typeof fetch;
    clearAuthRequired();
    setFlow(true);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    handleShellWsMessage('home', { type: 'services_changed', data: [] });
    window.fetch = realFetch;
  });

  it('shows the stored window and says what always counts', async () => {
    fetchMock.mockResolvedValueOnce(prefs('86400s'));
    mount();
    await vi.waitFor(() => expect(select()?.value).toBe('86400'));
    expect(select().getAttribute('aria-label')).toBe('Count items due within');
    expect(fetchMock.mock.calls[0]![0]).toBe('/forts/home/api/flow/v1/me/preferences');
    expect(row()!.textContent).toContain('Overdue items and items with no due date always count.');
  });

  it('shows Any time when no window is stored, and saves and clears one', async () => {
    fetchMock.mockResolvedValueOnce(prefs());
    mount();
    await vi.waitFor(() => expect(select()?.value).toBe('any'));

    fetchMock.mockResolvedValueOnce(prefs('86400s'));
    choose('86400');
    await vi.waitFor(() => expect(patches()).toEqual([{ preferences: { badge_due_within: '86400s' } }]));
    await new Promise((r) => setTimeout(r));
    expect(select().value).toBe('86400');

    fetchMock.mockResolvedValueOnce(prefs());
    choose('any');
    await vi.waitFor(() => expect(patches()[1]).toEqual({ clear_badge_due_within: true }));
    await new Promise((r) => setTimeout(r));
    expect(select().value).toBe('any');
  });

  it('saves one choice at a time and ends on the last', async () => {
    fetchMock.mockResolvedValueOnce(prefs());
    mount();
    await vi.waitFor(() => expect(select()).toBeTruthy());
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (answer = r)));
    fetchMock.mockResolvedValueOnce(prefs('604800s'));
    choose('3600');
    choose('259200');
    choose('604800');
    expect(patches()).toHaveLength(1);
    answer(prefs('3600s'));
    await vi.waitFor(() => expect(patches()).toHaveLength(2));
    await new Promise((r) => setTimeout(r));
    expect(patches()[1]).toEqual({ preferences: { badge_due_within: '604800s' } });
    expect(select().value).toBe('604800');
  });

  it('goes back to the stored window when saving fails', async () => {
    fetchMock.mockResolvedValueOnce(prefs('3600s'));
    mount();
    await vi.waitFor(() => expect(select()?.value).toBe('3600'));
    fetchMock.mockResolvedValueOnce(json({}, 500));
    choose('86400');
    await vi.waitFor(() => expect(toasts().some((t) => t.message.startsWith('Could not save'))).toBe(true));
    await vi.waitFor(() => expect(select().value).toBe('3600'));
  });

  it('is hidden without a connected Flow, and with a Flow that has no preferences', async () => {
    setFlow(false);
    mount();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response('404 page not found', { status: 404 }));
    setFlow(true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r));
    expect(row()).toBeNull();
  });

  it('offers another try when loading fails', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    mount();
    await vi.waitFor(() => expect(row()?.textContent).toContain('Could not load this setting.'));
    fetchMock.mockResolvedValueOnce(prefs('3600s'));
    row()!.querySelector('void-button')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(select()?.value).toBe('3600'));
  });

  it('does not load again when other services change', async () => {
    fetchMock.mockResolvedValueOnce(prefs('3600s'));
    mount();
    await vi.waitFor(() => expect(select()?.value).toBe('3600'));
    setFlow(true, [{ name: 'hive', label: 'Hive', connected: true, ui: true }]);
    await new Promise((r) => setTimeout(r));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
