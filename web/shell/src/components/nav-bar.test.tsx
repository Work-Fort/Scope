import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'solid-js/web';
import { MemoryRouter, Route, createMemoryHistory } from '@solidjs/router';
import NavBar from './nav-bar';
import { forceRefresh } from '../lib/force-refresh';
import { handedness, toggleHandedness } from '../stores/theme';

vi.mock('../lib/force-refresh', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/force-refresh')>()),
  forceRefresh: vi.fn(() => Promise.resolve()),
}));

describe('NavBar force refresh', () => {
  let dispose: () => void;

  beforeEach(() => {
    vi.mocked(forceRefresh).mockClear();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    const history = createMemoryHistory();
    history.set({ value: '/forts/home/status' });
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
    document.body.innerHTML = '';
    if (handedness() === 'left') toggleHandedness();
    vi.unstubAllGlobals();
  });

  const item = () =>
    document.querySelector('void-dropdown-menu-item[value="force-refresh"]') as HTMLElement;
  const dialog = () => document.querySelector('void-dialog') as HTMLElement & { open: boolean };
  const select = () => item().dispatchEvent(new CustomEvent('void-select', { bubbles: true }));
  const press = (label: string) =>
    [...dialog().querySelectorAll('void-button')]
      .find((b) => b.textContent?.trim() === label)!
      .dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
  const markBusy = () => {
    const el = document.createElement('div');
    el.dataset.wfBusy = 'true';
    document.body.append(el);
  };

  it('shows the entry just above Service status in both layouts', () => {
    for (let i = 0; i < 2; i++) {
      expect(item().textContent?.trim()).toBe('Force refresh');
      expect(item().nextElementSibling?.getAttribute('value')).toBe('status');
      toggleHandedness();
    }
  });

  it('refreshes immediately when nothing is unsaved', () => {
    select();
    expect(forceRefresh).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it('asks first when busy; cancel and dismiss do not refresh', () => {
    markBusy();
    select();
    expect(dialog().open).toBe(true);
    press('Cancel');
    expect(dialog().open).toBe(false);

    select();
    dialog().dispatchEvent(new CustomEvent('void-close'));
    expect(dialog().open).toBe(false);
    expect(forceRefresh).not.toHaveBeenCalled();
  });

  it('refreshes once confirmed', () => {
    markBusy();
    select();
    expect(forceRefresh).not.toHaveBeenCalled();
    press('Refresh');
    expect(forceRefresh).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });
});
