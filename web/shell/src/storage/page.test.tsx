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
    expect(row('apps').textContent).toContain('0 B');
  });

  it('names what is missing instead of counting it as 0', async () => {
    answers = partial();
    setServices(partialEntries());
    open();
    await until(() => expect(root.querySelector('[data-incomplete-badge]')).not.toBeNull());
    const gaps = Object.fromEntries([...root.querySelectorAll<HTMLElement>('[data-gap]')].map((e) => [e.dataset.gap, e.textContent]));
    expect(gaps).toEqual({
      jobs: 'Jobs can’t be reached.',
      notes: 'Notes is still counting.',
    });
    expect(root.querySelector('[data-silent]')!.textContent).toBe('Code and Apps don’t report storage. Anything stored there isn’t counted.');
    expect(figure('live')).toContain('26 GB known');
    for (const name of ['code', 'apps']) expect(row(name)).toBeNull();
    for (const name of ['jobs', 'notes']) {
      expect(row(name).textContent).toContain('Unknown');
      expect(row(name).textContent).not.toContain('0 B');
    }
    expect(calls.some((c) => c.startsWith('jobs'))).toBe(false);
  });

  it('never replaces a total that is withheld with what the viewer can see', async () => {
    answers.files = report('files', { fortTotalsWithheld: true, visibleLiveBytes: 3n * GB, buckets: [{ kind: 'folder', id: 'c', name: 'mine', liveBytes: 3n * GB }] });
    setServices(allEntries());
    open();
    await until(() => expect(figure('live')).toContain('20 GB known'));
    expect(root.querySelector('[data-gap="files"]')!.textContent).toBe('Files doesn’t show you its total.');
    expect(root.querySelector('[data-buckets="files"]')!.textContent).toContain('what you can see uses 3.0 GB');
  });

  it('leaves projects’ services out', async () => {
    setServices([entry('notes'), entry('images', { project_id: 'prj_1' })]);
    open();
    await until(() => expect(row('notes')).not.toBeNull());
    expect(row('images')).toBeNull();
    expect(calls.map((c) => c.split('?')[0])).toEqual(['notes']);
  });

  it('adds the next page of entries once each, without changing the total', async () => {
    setServices(allEntries());
    open();
    await until(() => expect(root.querySelectorAll('[data-buckets="files"] tbody tr')).toHaveLength(10));
    press('Show more of Files');
    // The second page repeats one entry of the first.
    await until(() => expect(root.querySelectorAll('[data-buckets="files"] tbody tr')).toHaveLength(13));
    expect(calls.at(-1)).toContain('page_token=page-2');
    expect(root.querySelector('[aria-label="Show more of Files"]')).toBeNull();
    expect(figure('live')).toContain('34 GB');
  });

  it('opens a service’s own start, and offers nothing for one without an app', async () => {
    setServices(allEntries());
    const history = open();
    await until(() => expect(row('files')).not.toBeNull());
    expect(row('apps').querySelector('void-button')).toBeNull();
    press('Open Files');
    await until(() => expect(history.get()).toBe('/forts/home/files'));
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
    answers = { notes: report('notes', { incomplete: true }) };
    expect(show(await load([entry('notes')]), 10n * GB)).toBeNull();
    expect(root.querySelector('void-progress')).toBeNull();
    expect(root.querySelector('[data-metric="live"]')!.textContent).toContain('Unknown');
  });
});
