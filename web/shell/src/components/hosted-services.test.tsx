import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';
import AppLauncher from './app-launcher';
import HostedServices from './hosted-services';
import ServiceStatus from './service-status';
import { handleShellWsMessage, services } from '../stores/services';
import { dismissToast, toasts } from '../stores/toasts';
import { banners } from '../stores/banners';
import { findHosted, groupByProject, resetProjectNames } from '../lib/hosted-services';

const PROJECTS = 60;
const PER_PROJECT = 10;
const fortWide = ['hive', 'flow'].map((name) => ({ name, label: name === 'hive' ? 'Hive' : 'Flow', route: `/${name}`, ui: true, connected: true }));
const pad = (n: number) => String(n).padStart(3, '0');
/** 600 hosted services of 60 projects. */
const hosted = Array.from({ length: PROJECTS * PER_PROJECT }, (_, i) => ({
  name: `rt_${i}`, label: `Service ${pad(i)}`, route: `/rt_${i}`, ui: true, connected: i % 7 !== 0,
  project_id: `prj_${pad(i % PROJECTS)}`,
}));
/** Hive's directory with 1,000 members, as a user who may read it gets it. */
const directory = {
  etag: 'x',
  teams: [{
    id: 'tm_1', slug: 'all', display_name: 'All', sharkfin_handle: null,
    members: Array.from({ length: 1000 }, (_, i) => ({ kind: 'user', principal: `u${i}`, username: `user${i}` })),
    projects: Array.from({ length: PROJECTS }, (_, i) => ({ id: `prj_${pad(i)}`, name: `Project ${pad(i)}` })),
  }],
};

const push = (data: unknown[], extra = {}) => { handleShellWsMessage('home', { type: 'services_changed', data, ...extra }); flush(); };
const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const text = (sel: string) => all(sel).map((e) => e.textContent?.trim());
const search = (value: string) => {
  document.querySelector('void-input')!.dispatchEvent(new CustomEvent('void-input', { detail: { value } }));
  flush();
};

let dispose: () => void;
let history: ReturnType<typeof renderAtRoute>['history'];
let directoryStatus = 200;
const show = (view: Parameters<typeof renderAtRoute>[1], route = '/forts/home/flow') => {
  const root = document.createElement('div');
  document.body.append(root);
  ({ dispose, history } = renderAtRoute(route, view, root));
  flush();
};
const openMenu = () => {
  document.querySelector('void-popover')!.dispatchEvent(new CustomEvent('void-open'));
  flush();
};

beforeEach(() => {
  directoryStatus = 200;
  resetProjectNames();
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(
    String(url).endsWith('/api/hive/v1/directory/teams')
      ? new Response(JSON.stringify(directory), { status: directoryStatus })
      : new Response('{}'),
  )));
  push([...fortWide, ...hosted]);
});
afterEach(() => {
  dispose?.();
  push([]);
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('Hosted services in the 9-dot menu', () => {
  it('shows apps as tiles and only a few hosted services, under their projects', async () => {
    show(() => <AppLauncher />);
    expect(text('.app-launcher__tile .app-launcher__label')).toEqual(['Hive', 'Flow']);
    expect(all('.app-launcher__row')).toHaveLength(6);
    expect(text('.app-launcher__project-name')).toEqual(['prj_000']);
    openMenu();
    await vi.waitFor(() => expect(text('.app-launcher__project-name')).toEqual(['Project 000']));
    expect(document.querySelector('[data-action="hosted-all"]')!.textContent).toContain('See all 600 hosted services');
  });

  it('finds a service by project and name, and opens it', async () => {
    show(() => <AppLauncher />);
    openMenu();
    await vi.waitFor(() => expect(text('.app-launcher__project-name')).toEqual(['Project 000']));
    search('project 042 102');
    expect(text('.app-launcher__project-name')).toEqual(['Project 042']);
    expect(text('.app-launcher__row')).toEqual(['Service 102']);
    expect(all('.app-launcher__tile')).toHaveLength(0);
    all('.app-launcher__row')[0].click();
    flush();
    expect(history.get()).toBe('/forts/home/rt_102');
  });

  it('searches the apps too, and says when nothing matches', () => {
    show(() => <AppLauncher />);
    search('flo');
    expect(text('.app-launcher__tile .app-launcher__label')).toEqual(['Flow']);
    expect(all('.app-launcher__row')).toHaveLength(0);
    search('zzz');
    expect(document.querySelector('.app-launcher__empty')?.textContent).toBe('No app or project matches');
  });

  it('takes a long result to the App Store with the same search', () => {
    show(() => <AppLauncher />);
    search('prj_00');
    const more = document.querySelector<HTMLElement>('[data-action="hosted-all"]')!;
    expect(more.textContent).toContain('See all 100 matches');
    more.click();
    flush();
    expect(history.get()).toBe('/forts/home/apps?hosted=prj_00');
  });

  it('keeps project IDs when the user may not read the names', async () => {
    directoryStatus = 403;
    show(() => <AppLauncher />);
    openMenu();
    await new Promise((r) => setTimeout(r));
    flush();
    expect(text('.app-launcher__project-name')).toEqual(['prj_000']);
  });

  it('looks as before on a fort without hosted services', () => {
    push(fortWide);
    show(() => <AppLauncher />);
    openMenu();
    expect(document.querySelector('.app-launcher void-input')).toBeNull();
    expect(document.querySelector('.app-launcher__hosted')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Hosted services in the App Store', () => {
  it('shows one page at a time and searches all of them', async () => {
    show(() => <HostedServices query="" />);
    expect(all('[data-hosted]')).toHaveLength(20);
    expect(document.querySelector('void-pagination')).not.toBeNull();
    await vi.waitFor(() => expect(text('.hosted-services__project')).toEqual(['Project 000', 'Project 001']));
    search('Project 059');
    expect(all('[data-hosted]')).toHaveLength(10);
    expect(document.querySelector('[data-hosted-count]')!.textContent).toBe('10 of 600 services');
    expect(document.querySelector('void-pagination')).toBeNull();
  });

  it('starts with the search it was opened with', () => {
    show(() => <HostedServices query="prj_007 service 067" />);
    expect(all('[data-hosted]').map((e) => e.dataset.hosted)).toEqual(['rt_67']);
  });
});

describe('Opening a hosted service', () => {
  const svc = (i: number, extra = {}) => ({ name: `rt_${i}`, label: `Service ${i}`, route: `/rt_${i}`, ui: true, connected: true, project_id: 'prj_1', ...extra });
  const launches = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/apps/launch'));
  let tab: { closed: boolean; opener: unknown; document: Document; close: () => void };
  let went: string[];
  let respond: () => Promise<Response>;

  beforeEach(() => {
    went = [];
    const doc = document.implementation.createHTMLDocument();
    doc.addEventListener('click', (e) => { went.push((e.target as HTMLAnchorElement).href); e.preventDefault(); });
    tab = { closed: false, opener: window, document: doc, close: vi.fn() };
    vi.stubGlobal('open', vi.fn(() => tab));
    respond = async () => new Response(JSON.stringify({ launch_url: 'https://a.apps.example/#t', app_domain: 'apps.example' }));
    vi.stubGlobal('fetch', vi.fn((url: string) => String(url).endsWith('/api/apps/launch') ? respond() : Promise.resolve(new Response('{}'))));
    push([...fortWide, svc(1, { route_id: 'rte_1' }), svc(2)]);
  });
  afterEach(() => { for (const t of toasts()) dismissToast(t.id); });

  it('opens it from the menu in a tab of its own, marked as such', async () => {
    show(() => <AppLauncher />);
    openMenu();
    const [open, closed] = all('.app-launcher__row');
    expect(open.getAttribute('aria-label')).toBe('Service 1, opens in a new tab');
    expect(open.querySelector('.external-link-icon')).not.toBeNull();
    expect(closed.getAttribute('aria-label')).toBeNull();
    expect(closed.querySelector('.external-link-icon')).toBeNull();
    expect(document.querySelector('.app-launcher__tile .external-link-icon')).toBeNull();
    expect(launches()).toHaveLength(0);

    open.click();
    // Twice is still one tab.
    open.click();
    flush();
    await vi.waitFor(() => expect(went).toEqual(['https://a.apps.example/#t']));
    expect(window.open).toHaveBeenCalledOnce();
    expect(launches()).toHaveLength(1);
    expect(JSON.parse(String(launches()[0][1]!.body))).toEqual({ route_id: 'rte_1' });
    expect(tab.opener).toBeNull();
    expect(history.get()).toBe('/forts/home/flow');
  });

  it('only shows the page of one that Pylon names no route for', () => {
    show(() => <AppLauncher />);
    all('.app-launcher__row')[1].click();
    flush();
    expect(history.get()).toBe('/forts/home/rt_2');
    expect(window.open).not.toHaveBeenCalled();
    expect(launches()).toHaveLength(0);
  });

  it('opens it from the App Store, and offers no button for the other', async () => {
    show(() => <HostedServices query="" />);
    const buttons = all('[data-hosted] void-button');
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Open Service 1 in a new tab']);
    expect(document.querySelector('[data-hosted="rt_2"]')!.textContent).toContain('Not available in WorkFort yet');
    buttons[0].dispatchEvent(new CustomEvent('void-click'));
    await vi.waitFor(() => expect(went).toHaveLength(1));
  });

  it('says why it did not open, and can be tried again', async () => {
    respond = async () => new Response(JSON.stringify({ code: 'no_access' }), { status: 404 });
    show(() => <AppLauncher />);
    all('.app-launcher__row')[0].click();
    await vi.waitFor(() => expect(toasts().map((t) => t.message)).toEqual([
      "You can't open Service 1. It's gone, or you don't have access to it any more.",
    ]));
    expect(tab.close).toHaveBeenCalled();
    expect(went).toEqual([]);
    all('.app-launcher__row')[0].click();
    await vi.waitFor(() => expect(launches()).toHaveLength(2));
  });
});

describe('Hosted services elsewhere', () => {
  it('leaves the status table to the fort and links to the list', () => {
    show(() => <ServiceStatus />);
    expect(all('.service-status__table tbody tr')).toHaveLength(2);
    expect(document.querySelector('[data-hosted-note] a')!.getAttribute('href')).toBe('/forts/home/apps?hosted=');
  });

  it('shows how many hosted services run as a progress bar on the status page, and follows them', () => {
    type Bar = HTMLElement & { value: number; max: number };
    const bar = () => document.querySelector<Bar>('.service-status void-progress');
    const note = () => document.querySelector('[data-hosted-note]')!.textContent;
    show(() => <ServiceStatus />);
    // Every seventh of the 600 is stopped.
    expect([bar()!.value, bar()!.max]).toEqual([514, 600]);
    expect(note()).toContain('514 of 600 hosted services running.');
    expect(bar()!.hasAttribute('color')).toBe(false);

    push([...fortWide, ...hosted.slice(0, 3)]);
    expect([bar()!.value, bar()!.max]).toEqual([2, 3]);
    expect(note()).toContain('2 of 3 hosted services running.');
  });

  it('has no progress bar on the status page without hosted services', () => {
    push(fortWide);
    show(() => <ServiceStatus />);
    expect(all('.service-status__table tbody tr')).toHaveLength(2);
    expect(document.querySelector('.service-status void-progress')).toBeNull();
    expect(document.querySelector('[data-hosted-note]')).toBeNull();
  });

  it('keeps them when a fort-wide list is pushed, and drops them with a full one', () => {
    push(fortWide.slice(0, 1), { fort_wide: true });
    expect(services()).toHaveLength(601);
    push(fortWide);
    expect(services()).toHaveLength(2);
  });

  it('says nothing when a hosted service stops, only when an app does', () => {
    const before = toasts().length;
    push([...fortWide, ...hosted.map((s) => ({ ...s, connected: false }))]);
    expect(toasts()).toHaveLength(before);
    expect(banners().filter((b) => b.key.startsWith('disconnected:home:rt_'))).toEqual([]);
    push([{ ...fortWide[0], connected: false }, fortWide[1]]);
    expect(toasts()).toHaveLength(before + 1);
  });

  it('separates projects that share a name', () => {
    const list = services().filter((s) => ['rt_1', 'rt_2'].includes(s.name));
    const groups = groupByProject(findHosted(list, '', () => 'Same'), () => 'Same');
    expect(groups.map((g) => g.id)).toEqual(['prj_001', 'prj_002']);
  });
});
