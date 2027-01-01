import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderAtRoute } from '../test-router';
import AppLauncher, { TILES_SHOWN } from './app-launcher';
import { leave, loadForts, resetFortsForTests } from '../lib/forts';
import { onOpenSettingsRequest } from '../stores/settings-request';
import { handleShellWsMessage } from '../stores/services';
import { clearServiceBadges, setServiceBadge } from '../stores/service-badges';
import { flush } from 'solid-js';

const service = (name: string, label: string) => ({
  name,
  label,
  route: `/${name}`,
  ui: true,
  connected: true,
});

const setServices = (data: unknown[]) =>
  handleShellWsMessage('home', { type: 'services_changed', data });

describe('App launcher icons', () => {
  let dispose: () => void;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    setServices([{ ...service('beacon', 'Beacon'), icon: 'git-branch' }, service('mystery', 'Mystery')]);
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute('/forts/home/beacon', () => <AppLauncher />, root));
  });

  afterEach(() => {
    dispose();
    setServices([]);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  const iconOf = (label: string) => {
    const tile = [...document.querySelectorAll('.app-launcher__tile')].find(
      (t) => t.textContent?.trim() === label,
    )!;
    return tile.querySelector('.app-launcher__icon > svg')!;
  };

  it('draws the icon a service names instead of the generic grid', () => {
    const icon = iconOf('Beacon');
    expect(icon.getAttribute('data-icon')).toBe('git-branch');
    expect(icon.querySelectorAll('circle')).toHaveLength(3);
    expect(icon.querySelectorAll('path')).toHaveLength(2);
    expect(icon.querySelector('rect')).toBeNull();
  });

  it('falls back to the four-square grid for services that name none, whatever their name', () => {
    const icon = iconOf('Mystery');
    expect(icon.getAttribute('data-icon')).toBe('generic');
    expect(icon.querySelectorAll('rect')).toHaveLength(4);
    // Names Scope once guessed an icon from.
    const once = ['chat', 'sharkfin', 'nexus', 'agents', 'hive', 'combine', 'auth', 'passport'];
    setServices(once.map((name) => service(name, name)));
    flush();
    for (const name of once) expect(iconOf(name).getAttribute('data-icon')).toBe('generic');
  });

  it('shows the icon a service names, whatever its name', () => {
    setServices([
      { ...service('beacon', 'Beacon'), icon: 'gauge' },
      { ...service('mystery', 'Mystery'), icon: 'workflow' },
    ]);
    flush();
    expect(iconOf('Beacon').getAttribute('data-icon')).toBe('gauge');
    expect(iconOf('Mystery').getAttribute('data-icon')).toBe('workflow');
  });

  it('draws the mail icon for a service that names it', () => {
    setServices([{ ...service('mystery', 'Mystery'), icon: 'mail' }]);
    flush();
    const icon = iconOf('Mystery');
    expect(icon.getAttribute('data-icon')).toBe('mail');
    expect(icon.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(icon.querySelectorAll('rect')).toHaveLength(1);
    expect(icon.querySelectorAll('path')).toHaveLength(1);
  });

  it('draws the package icon for a service that names it', () => {
    setServices([{ ...service('mystery', 'Mystery'), icon: 'package' }]);
    flush();
    const icon = iconOf('Mystery');
    expect(icon.getAttribute('data-icon')).toBe('package');
    expect(icon.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(icon.querySelectorAll('path')).toHaveLength(5);
  });

  it('draws the rocket icon for a service that names it', () => {
    setServices([{ ...service('mystery', 'Mystery'), icon: 'rocket' }]);
    flush();
    const icon = iconOf('Mystery');
    expect(icon.getAttribute('data-icon')).toBe('rocket');
    expect(icon.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(icon.querySelectorAll('path')).toHaveLength(4);
  });

  it('shows the grid for keys it does not know, and never markup or a URL', () => {
    for (const icon of ['no-such-icon', 'constructor', '<svg onload=alert(1)>', 'https://evil.example/i.svg']) {
      setServices([{ ...service('mystery', 'Mystery'), icon }]);
      flush();
      expect(iconOf('Mystery').getAttribute('data-icon')).toBe('generic');
    }
  });
});

describe('App launcher badges', () => {
  let dispose: () => void;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    setServices([service('flow', 'Flow'), service('hive', 'Hive')]);
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute('/forts/home/hive', () => <AppLauncher />, root));
  });

  afterEach(() => {
    dispose();
    clearServiceBadges();
    setServices([]);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  const tile = (name: string) => document.querySelector(`.app-launcher__tile[data-service="${name}"]`)!;
  const trigger = () => document.querySelector('.app-launcher__trigger')!;

  it('shows no badges while every count is zero', () => {
    expect(document.querySelector('.app-launcher__badge')).toBeNull();
    expect(document.querySelector('.app-launcher__trigger-badge')).toBeNull();
    expect(trigger().getAttribute('aria-label')).toBe('Open app launcher');
  });

  it('renders a per-app count and an aggregate trigger indicator', () => {
    setServiceBadge('flow', 3);
    flush();
    expect(tile('flow').querySelector('.app-launcher__badge')?.textContent).toBe('3');
    expect(tile('flow').getAttribute('aria-label')).toBe('Flow, 3 open actions');
    // The status dot keeps its place next to the badge.
    expect(tile('flow').querySelector('.app-launcher__dot void-status-dot')).not.toBeNull();
    expect(tile('hive').querySelector('.app-launcher__badge')).toBeNull();
    expect(document.querySelector('.app-launcher__trigger-badge')).not.toBeNull();
    expect(trigger().getAttribute('aria-label')).toBe('Open app launcher, 3 open actions');

    setServiceBadge('hive', 1);
    flush();
    expect(trigger().getAttribute('aria-label')).toBe('Open app launcher, 4 open actions');
  });

  it('caps large counts at 99+', () => {
    setServiceBadge('flow', 250);
    flush();
    expect(tile('flow').querySelector('.app-launcher__badge')?.textContent).toBe('99+');
  });

  it('ignores counts of services not in the launcher', () => {
    setServiceBadge('ghost', 5);
    flush();
    expect(document.querySelector('.app-launcher__trigger-badge')).toBeNull();
  });
});

describe('App launcher menu', () => {
  let dispose: () => void;
  let history: ReturnType<typeof renderAtRoute>['history'];
  const forts = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `f${i}`, label: `Fort ${i}`, local: false }));
  const mount = async (fortCount: number, services: unknown[]) => {
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(new Response(
      JSON.stringify(String(url).endsWith('/api/forts') ? forts(fortCount) : { services: [service('hive', 'Hive')] }),
    ))));
    await loadForts();
    setServices(services);
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose, history } = renderAtRoute('/forts/f0/hive', () => <AppLauncher />, root));
    flush();
  };
  const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
  const press = (selector: string, type = 'void-click', detail?: unknown) => {
    document.querySelector(selector)!.dispatchEvent(new CustomEvent(type, { detail }));
    flush();
  };
  const isOpen = () => (document.querySelector('void-popover') as HTMLElement & { open: boolean }).open;

  afterEach(() => {
    dispose();
    setServices([]);
    resetFortsForTests();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows only the open fort, and switches in the list behind it', async () => {
    const to = vi.spyOn(leave, 'to').mockImplementation(() => {});
    await mount(3, [service('hive', 'Hive')]);
    press('void-popover', 'void-open');
    expect(all('[data-action="forts"]').map((e) => e.textContent)).toEqual(['FortFort 0']);
    expect(document.querySelector('.app-launcher')!.textContent).not.toMatch(/Fort [12]/);
    document.querySelector<HTMLElement>('[data-action="forts"]')!.click();
    flush();
    expect(all('.app-launcher__tile')).toHaveLength(0);
    expect(all('.fort-list__name').map((e) => e.textContent)).toEqual(['Fort 0', 'Fort 1', 'Fort 2']);
    await vi.waitFor(() => expect(document.querySelector('[data-fort="f1"]')!.textContent).toContain('Connected'));
    document.querySelector<HTMLElement>('[data-fort="f1"] .fort-list__open')!.click();
    flush();
    expect(to).toHaveBeenCalledWith('/forts/f1');
    await vi.waitFor(() => expect(isOpen()).toBe(false));
  });

  it('stays short with 1,000 forts and 1,000 apps, and asks no fort until its list opens', async () => {
    await mount(1000, Array.from({ length: 1000 }, (_, i) => service(`app${i}`, `App ${i}`)));
    vi.mocked(fetch).mockClear();
    press('void-popover', 'void-open');
    expect(fetch).not.toHaveBeenCalled();
    expect(all('.app-launcher__tile')).toHaveLength(TILES_SHOWN);
    expect(document.querySelector('[data-action="apps-all"]')!.textContent).toContain('See all 1000 apps');
    press('.app-launcher void-input', 'void-input', { value: 'app 777' });
    expect(all('.app-launcher__tile').map((t) => t.dataset.service)).toEqual(['app777']);
    press('.app-launcher void-input', 'void-input', { value: 'zzz' });
    expect(document.querySelector('.app-launcher__empty')?.textContent).toBe('No app or project matches');
  });

  it('opens the App Store, Storage and Service status, and closes', async () => {
    await mount(1, [service('hive', 'Hive')]);
    for (const [action, page] of [['app-store', 'apps'], ['storage', 'storage'], ['status', 'status']]) {
      press('void-popover', 'void-open');
      expect(isOpen()).toBe(true);
      if (action === 'app-store') expect(document.querySelector('[data-action="app-store"]')!.textContent!.trim()).toBe('Apps · Manage apps');
      press(`[data-action="${action}"]`);
      await vi.waitFor(() => expect(history.get()).toBe(`/forts/f0/${page}`));
      await vi.waitFor(() => expect(isOpen()).toBe(false));
    }
  });

  it('has bordered buttons, at most 4 on a line, with the apps and in the list of forts', async () => {
    await mount(2, [service('hive', 'Hive')]);
    const check = () => {
      expect(all('.app-launcher void-button').length).toBeGreaterThan(1);
      for (const b of all('.app-launcher void-button')) expect(b.getAttribute('variant')).toBe('outline');
      expect(document.querySelector('.app-launcher__footer')!.children.length).toBeLessThanOrEqual(4);
    };
    check();
    document.querySelector<HTMLElement>('[data-action="forts"]')!.click();
    flush();
    check();
    const tabs: string[] = [];
    const stop = onOpenSettingsRequest((tab) => tabs.push(tab));
    press('[data-action="manage-forts"]');
    stop();
    expect(tabs).toEqual(['forts']);
  });
});
