// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { JsonValue } from '@bufbuild/protobuf';
import { handleShellWsMessage } from '../stores/services';
import { renderAtRoute } from '../test-router';
import { loadUsage } from './api';
import type { Answer } from './model';
import { StoragePage, StorageView } from './page';
import { allEntries, complete, entry, GB, partial, partialEntries, report, secondPage } from './storage.fixture';

let root: HTMLElement;
let dispose = () => {};
let calls: string[];
let answers: Record<string, JsonValue>;
const setServices = (data: unknown[]) => handleShellWsMessage('home', { type: 'services_changed', data });

beforeEach(() => {
  calls = [];
  answers = complete();
  root = document.body.appendChild(document.createElement('div'));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://x');
    const service = /^\/forts\/home\/api\/([^/]+)\/v1\/storage\/usage$/.exec(url.pathname)?.[1];
    if (!service) return new Response('{}');
    calls.push(service + url.search);
    const body = url.searchParams.get('page_token') ? secondPage() : answers[service];
    return body === undefined ? new Response('no', { status: 404 }) : Response.json(body);
  }));
});
afterEach(() => { dispose(); dispose = () => {}; root.remove(); setServices([]); vi.unstubAllGlobals(); });

const open = () => {
  const at = renderAtRoute('/forts/home/storage', StoragePage, root, '/storage');
  dispose = at.dispose;
  return at.history;
};
const until = (check: () => void) => vi.waitFor(() => { flush(); check(); });
const figure = (name: string) => root.querySelector(`[data-metric="${name}"]`)!.textContent!;
const row = (name: string) => root.querySelector(`[data-storage-service="${name}"]`)!;
const press = (label: string) => root.querySelector(`void-button[aria-label="${label}"]`)!.dispatchEvent(new CustomEvent('void-click'));

describe('the Storage page', () => {
  it('keeps the four counts apart and says that no allowance is configured', async () => {
    setServices(allEntries());
    open();
    await until(() => expect(figure('live')).toContain('34 GB'));
    expect(figure('reclaimable')).toContain('14 GB');
    expect(figure('pending')).toContain('1.5 GB');
    expect(figure('backups')).toContain('20 GB');
    expect(root.querySelector('[data-incomplete], [data-incomplete-badge], [data-quota], void-progress')).toBeNull();
    expect(root.querySelector('[data-allowance]')!.textContent).toBe('No storage allowance is configured for this Fort.');
    expect(row('starport').textContent).toContain('0 B');
  });

  it('names what is missing instead of counting it as 0', async () => {
    answers = partial();
    setServices(partialEntries());
    open();
    await until(() => expect(root.querySelector('[data-incomplete-badge]')).not.toBeNull());
    const gaps = Object.fromEntries([...root.querySelectorAll<HTMLElement>('[data-gap]')].map((e) => [e.dataset.gap, e.textContent]));
    expect(gaps).toEqual({
      nexus: 'Nexus can’t be reached.',
      flow: 'Flow is still counting.',
      combine: 'Combine doesn’t report its storage yet.',
      starport: 'Starport isn’t among the Fort’s services that you can see.',
    });
    expect(figure('live')).toContain('26 GB known');
    for (const name of ['nexus', 'flow', 'combine', 'starport']) {
      expect(row(name).textContent).toContain('Unknown');
      expect(row(name).textContent).not.toContain('0 B');
    }
    expect(calls.some((c) => c.startsWith('nexus') || c.startsWith('starport'))).toBe(false);
  });

  it('never replaces a total that is withheld with what the viewer can see', async () => {
    answers.sharkfin = report('sharkfin', { fortTotalsWithheld: true, visibleLiveBytes: 3n * GB, buckets: [{ kind: 'channel', id: 'c', name: 'mine', liveBytes: 3n * GB }] });
    setServices(allEntries());
    open();
    await until(() => expect(figure('live')).toContain('20 GB known'));
    expect(root.querySelector('[data-gap="sharkfin"]')!.textContent).toBe('Chat doesn’t show you its total.');
    expect(root.querySelector('[data-buckets="sharkfin"]')!.textContent).toContain('what you can see uses 3.0 GB');
  });

  it('doesn’t take a project’s service for one of the Fort’s', async () => {
    setServices([entry('flow'), entry('factory', { project_id: 'prj_1' })]);
    open();
    await until(() => expect(root.querySelector('[data-gap="factory"]')).not.toBeNull());
    expect(calls.map((c) => c.split('?')[0])).toEqual(['flow']);
  });

  it('adds the next page of entries once each, without changing the total', async () => {
    setServices(allEntries());
    open();
    await until(() => expect(root.querySelectorAll('[data-buckets="sharkfin"] tbody tr')).toHaveLength(10));
    press('Show more of Chat');
    // The second page repeats one entry of the first.
    await until(() => expect(root.querySelectorAll('[data-buckets="sharkfin"] tbody tr')).toHaveLength(13));
    expect(calls.at(-1)).toContain('page_token=page-2');
    expect(root.querySelector('[aria-label="Show more of Chat"]')).toBeNull();
    expect(figure('live')).toContain('34 GB');
  });

  it('opens a service’s own start, and offers nothing for one without an app', async () => {
    setServices(allEntries());
    const history = open();
    await until(() => expect(row('sharkfin')).not.toBeNull());
    expect(row('starport').querySelector('void-button')).toBeNull();
    press('Open Chat');
    await until(() => expect(history.get()).toBe('/forts/home/chat'));
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  });
});

describe('the allowance', () => {
  const show = (list: Answer[], allowanceBytes: bigint | null) => {
    dispose = render(() => <StorageView fort="home" answers={list} now={Date.now()} allowanceBytes={allowanceBytes} servicePath={() => undefined} onOpen={() => {}} />, root);
    flush();
    return root.querySelector<HTMLElement>('[data-quota]');
  };
  const load = (entries: unknown[]) => loadUsage('home', entries as never);

  it.each([[50n, null, 68], [42n, 'warning', 80], [35n, 'critical', 97], [30n, 'critical', 113]] as const)('of %i GB', async (gb, level, percent) => {
    const banner = show(await load(allEntries()), gb * GB);
    expect(banner?.dataset.quota ?? null).toBe(level);
    expect(root.querySelector('[data-allowance]')!.textContent).toBe(`Live usage is ${percent}% of the allowance of ${gb} GB.`);
  });
  it('says that the share is of what is known when the total is incomplete', async () => {
    answers = partial();
    const banner = show(await load(partialEntries()), 30n * GB);
    expect(banner?.dataset.quota).toBe('warning');
    expect(banner!.textContent).toContain('Known live usage is 86%');
    expect(root.querySelector('[data-allowance]')!.textContent).toContain('The real share may differ.');
  });
  it('gives no share when no live usage is known', async () => {
    answers = { flow: report('flow', { incomplete: true }) };
    expect(show(await load([entry('flow')]), 10n * GB)).toBeNull();
    expect(root.querySelector('void-progress')).toBeNull();
    expect(root.querySelector('[data-metric="live"]')!.textContent).toContain('Unknown');
  });
});
