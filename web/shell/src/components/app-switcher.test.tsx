import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'solid-js/web';
import { MemoryRouter, Route, createMemoryHistory } from '@solidjs/router';
import NavBar from './nav-bar';
import { handleShellWsMessage } from '../stores/services';

// As on Tauri desktop, where the empty bar drags the window.
vi.mock('../lib/drag-region', () => ({ dragRegion: '' }));

const service = (name: string, label: string, extra: Record<string, unknown> = {}) => ({
  name,
  label,
  route: `/${name}`,
  ui: true,
  connected: true,
  ...extra,
});

const setServices = (data: unknown[]) =>
  handleShellWsMessage('home', { type: 'services_changed', data });

describe('App switching from the top bar', () => {
  let dispose: () => void;
  let history: ReturnType<typeof createMemoryHistory>;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    setServices([
      service('chat', 'Chat', { display: 'nav' }),
      service('hive', 'Hive'),
      service('flow', 'Flow', { connected: false }),
      service('passport', 'Passport', { display: 'menu' }),
      service('headless', 'Headless', { ui: false }),
    ]);
    history = createMemoryHistory();
    history.set({ value: '/forts/home/chat/general' });
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(
      () => (
        <MemoryRouter history={history}>
          <Route path="/forts/:fort/*rest" component={() => <NavBar />} />
        </MemoryRouter>
      ),
      root,
    );
  });

  afterEach(() => {
    dispose();
    setServices([]);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  const tiles = () => [...document.querySelectorAll<HTMLButtonElement>('.app-launcher__tile')];
  const labels = (els: Element[]) => els.map((el) => el.textContent?.trim());
  const current = () => labels(tiles().filter((t) => t.getAttribute('aria-current') === 'page'));

  it('has no app links in the bar', () => {
    const bar = document.querySelector('void-nav-bar')!;
    expect(bar.querySelector('void-nav-links')).toBeNull();
    expect(bar.querySelectorAll('a')).toHaveLength(0);
  });

  it('keeps the empty bar area a window drag region', () => {
    for (const selector of ['void-nav-bar', 'void-brand', 'void-spacer']) {
      expect(document.querySelector(selector)!.hasAttribute('data-tauri-drag-region')).toBe(true);
    }
    // Tauri drags only from the pressed element itself: a press on the dots or
    // the name must open the menu.
    const launcher = document.querySelector('[aria-label="Open app launcher"]')!;
    for (const el of [launcher, ...launcher.querySelectorAll('*')]) {
      expect(el.hasAttribute('data-tauri-drag-region')).toBe(false);
    }
  });

  it('lists every enabled UI service in the launcher and marks the current one', () => {
    expect(labels(tiles())).toEqual(['Chat', 'Hive', 'Flow', 'Passport']);
    expect(current()).toEqual(['Chat']);
  });

  it('opens each app from its tile', async () => {
    for (const name of ['Hive', 'Flow', 'Passport', 'Chat']) {
      tiles().find((t) => t.textContent?.trim() === name)!.click();
      await vi.waitFor(() => expect(history.get()).toBe(`/forts/home/${name.toLowerCase()}`));
      await vi.waitFor(() => expect(current()).toEqual([name]));
    }
  });
});
