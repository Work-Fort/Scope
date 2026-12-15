import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'solid-js/web';
import { MemoryRouter, Route, createMemoryHistory } from '@solidjs/router';
import NavBar from './nav-bar';
import { forceRefresh } from '../lib/force-refresh';
import { handleShellWsMessage } from '../stores/services';
import { applyHandedness } from '../stores/theme';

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
    applyHandedness('right');
    vi.unstubAllGlobals();
  });

  const item = () =>
    document.querySelector('void-dropdown-menu-item[value="force-refresh"]') as HTMLElement;
  const dialog = () => document.querySelector('void-dialog:not(.settings)') as HTMLElement & { open: boolean };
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

describe('NavBar layout', () => {
  let dispose: () => void;
  let history: ReturnType<typeof createMemoryHistory>;

  const service = (name: string, label: string, display: 'nav' | 'menu' = 'nav') => ({
    name, label, route: `/${name}`, ui: true, connected: true, display,
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    handleShellWsMessage('home', {
      type: 'services_changed',
      data: [service('chat', 'Chat'), service('chatter', 'Chatter'), service('admin', 'Admin', 'menu')],
    });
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
    document.body.innerHTML = '';
    applyHandedness('right');
    handleShellWsMessage('home', { type: 'services_changed', data: [] });
    vi.unstubAllGlobals();
  });

  const bar = () => document.querySelector('void-nav-bar')!;
  const order = () => [...bar().children].map((el) => el.localName);
  const launcher = () => bar().querySelector('button[aria-label="Open app launcher"]')!;
  const name = () => launcher().querySelector('.shell-nav__brand')!.textContent;

  it('has exactly Settings, Force refresh and Sign out in the menu', () => {
    const content = document.querySelector('void-dropdown-menu-content')!;
    expect([...content.children].map((el) => el.textContent!.trim() || el.localName)).toEqual([
      'Settings…',
      'Force refresh',
      'void-dropdown-menu-separator',
      'Sign out',
    ]);
    expect(content.lastElementChild!.hasAttribute('destructive')).toBe(true);
  });

  it('opens and closes Settings', () => {
    const dialog = document.querySelector('void-dialog.settings') as HTMLElement & { open: boolean };
    expect(dialog.open).toBe(false);
    document
      .querySelector('void-dropdown-menu-item[value="settings"]')!
      .dispatchEvent(new CustomEvent('void-select', { bubbles: true }));
    expect(dialog.open).toBe(true);
    dialog.dispatchEvent(new CustomEvent('void-close'));
    expect(dialog.open).toBe(false);
  });

  it('shows WorkFort on every page, with app names only in the launcher', async () => {
    const currentApp = () =>
      bar().querySelector('[aria-current="page"] .app-launcher__label')?.textContent;
    const textOutsideLauncher = () => {
      const copy = bar().cloneNode(true) as HTMLElement;
      copy.querySelector('.app-launcher')!.remove();
      return copy.textContent;
    };
    for (const [path, app] of [
      ['chat/general', 'Chat'],
      ['chatter', 'Chatter'],
      ['status', undefined],
    ] as const) {
      history.set({ value: `/forts/home/${path}` });
      // The launcher's mark shows that the route change has been applied.
      await vi.waitFor(() => expect(currentApp()).toBe(app));
      expect(name()).toBe('WorkFort');
      expect(textOutsideLauncher()).not.toMatch(/Chat|Chatter|Admin/);
    }
  });

  it('puts the 9 dots and the name in one launcher button', () => {
    expect([...launcher().children].map((el) => el.localName)).toEqual(['svg', 'span']);
    expect(launcher().closest('void-popover-trigger')).not.toBeNull();
    // The launcher is all there is in the brand: no second copy of the name.
    const brand = bar().querySelector('void-brand')!;
    expect([...brand.children].map((el) => el.localName)).toEqual(['void-popover']);
    expect(launcher().textContent).toBe('WorkFort');
  });

  it('moves the same menu element to the other side', () => {
    const menu = bar().querySelector('void-dropdown-menu') as HTMLElement & { align: string };
    const rest = ['void-brand', 'void-spacer', 'void-popover'];
    expect(order()).toEqual([...rest, 'void-dropdown-menu']);
    expect(menu.align).toBe('end');
    applyHandedness('left');
    expect(order()).toEqual(['void-dropdown-menu', ...rest]);
    expect(bar().querySelector('void-dropdown-menu')).toBe(menu);
    expect(menu.align).toBe('start');
  });
});
