import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderAtRoute } from '../test-router';
import AppLauncher from './app-launcher';
import { handleShellWsMessage } from '../stores/services';
import { clearServiceBadges, setServiceBadge } from '../stores/service-badges';
import { flush } from 'solid-js';
import { WEB_BUNDLE_CAPABILITY } from '../lib/arcade';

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

describe('Arcade tile', () => {
  let dispose: () => void;
  let history: ReturnType<typeof renderAtRoute>['history'];
  const tile = () => document.querySelector<HTMLButtonElement>('.app-launcher__tile[data-page="arcade"]');
  const games = { ...service('combine', 'Combine'), capabilities: [WEB_BUNDLE_CAPABILITY] };

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    setServices([games]);
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose, history } = renderAtRoute('/forts/home/combine', () => <AppLauncher />, root));
  });

  afterEach(() => {
    dispose();
    setServices([]);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('opens the page and marks it as current', () => {
    expect(tile()!.textContent?.trim()).toBe('Arcade');
    expect(tile()!.hasAttribute('aria-current')).toBe(false);
    tile()!.click();
    flush();
    expect(history.get()).toBe('/forts/home/arcade');
    expect(tile()!.getAttribute('aria-current')).toBe('page');
    // It is a page, not a service: the online count leaves it out.
    expect(document.querySelector('.app-launcher__count')?.textContent).toContain('1/1');
  });

  it('is there only while the fort serves web bundles', () => {
    setServices([service('combine', 'Combine')]);
    flush();
    expect(tile()).toBeNull();
    setServices([{ ...games, ui: false }]);
    flush();
    expect(tile()).not.toBeNull();
  });
});
