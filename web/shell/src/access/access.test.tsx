import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { answerRead, BASE, bundlesBody, capabilitiesBody, FLOW_BASE, flowCapabilitiesBody, flowEntry, flowReport, FORT, serviceEntry } from './fixture';
import { policyBase } from './api';
import { mount, unmount } from './embed';

type Answer = { status: number; body?: unknown };
let el: HTMLElement;
let calls: string[];
let others: unknown[] = [];
/** Answers reads from the fixture unless `over` has something else to say. */
function fort(over: (method: string, path: string) => Answer | undefined = () => undefined, canReplace = true) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const [url, method] = [String(input), init?.method ?? 'GET'];
    calls.push(`${method} ${url}`);
    const own = over(method, url);
    if (own) return new Response(own.body === undefined ? null : JSON.stringify(own.body), { status: own.status });
    if (url === `/forts/${FORT}/api/services`) return Response.json({ services: [serviceEntry, ...others] });
    const body = method === 'GET' ? answerRead(url, canReplace) : undefined;
    return body ? Response.json(body) : new Response('no such route', { status: 404 });
  }));
}
const show = (service = 'combine') => { el = document.createElement('div'); document.body.append(el); mount(el, { fort: FORT, service }); };
const until = (text: string) => vi.waitFor(() => { flush(); expect(el.textContent).toContain(text); }, { timeout: 5000 });
const adds = () => [...el.querySelectorAll('void-button')].some((b) => b.textContent === 'Add access');

afterEach(() => { others = []; unmount(el); el.remove(); vi.unstubAllGlobals(); });

describe('when access can be changed', () => {
  it('offers it once the service can save', async () => {
    fort((method, path) => (method === 'POST' && path === `${BASE}/validate` ? { status: 200, body: { report: { valid: true } } } : undefined));
    show();
    await until('Can use');
    expect(adds()).toBe(true);
  });
  it('does not when the service says so but has no way to save', async () => {
    fort();
    show();
    await until('Combine can’t save changes from this page yet.');
    expect(adds()).toBe(false);
  });
  it('does not without permission, and doesn’t ask further', async () => {
    fort(undefined, false);
    show();
    await until('but not change it');
    expect(adds()).toBe(false);
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
  });
});

describe('Hive’s bundles', () => {
  const press = (name: string) => {
    [...el.querySelectorAll('void-button')].find((b) => b.textContent === name)!.dispatchEvent(new CustomEvent('void-click'));
    flush();
  };
  const refusing = (which: (at: number) => boolean) => ({
    status: 200,
    body: {
      report: {
        issues: bundlesBody.bundles.flatMap((_, i) => {
          const at = i + (answerRead(BASE) as { snapshot: { policy: { bundle_assignments: unknown[] } } }).snapshot.policy.bundle_assignments.length;
          return which(i) ? [{ severity: 'error', code: 'unknown_bundle', path: `bundle_assignments[${at}].bundle`, message: 'no' }] : [];
        }),
      },
    },
  });
  /** Bundle assignments in each draft that the service was asked to validate. */
  const drafts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init!.body)).draft.policy.bundle_assignments ?? []);
  const own = (answerRead(BASE) as { snapshot: { policy: { bundle_assignments: unknown[] } } }).snapshot.policy.bundle_assignments.length;
  /** Combine, saying whether it takes bundles. */
  const saying = (bundles_supported: boolean, validate: Answer, canReplace = true) => fort((method, path) => {
    if (path === `${BASE}/capabilities`) return { status: 200, body: { ...capabilitiesBody, bundles_supported } };
    return method === 'POST' && path === `${BASE}/validate` ? validate : undefined;
  }, canReplace);

  it('aren’t offered or counted where the service says it doesn’t take them, without trying any', async () => {
    others = [flowEntry];
    fort((method, path) => (method === 'POST' && path === `${FLOW_BASE}/validate` ? { status: 200, body: { report: { valid: true } } } : undefined));
    show('flow');
    await until('Can use');
    expect(drafts()).toEqual([[]]);
    expect(el.textContent).not.toContain('from Hive');
    press('Add access');
    expect(document.body.textContent).toContain('Flow can’t use bundles from Hive yet');
    expect(document.body.textContent).not.toContain('Bundle from Hive');
  });
  it('are offered where the service says it takes them, without trying any', async () => {
    saying(true, refusing(() => true));
    show();
    await until('Can use');
    expect(drafts().map((d) => d.length)).toEqual([own]);
    press('Add access');
    expect(document.body.textContent).toContain('Bundle from Hive');
  });
  it.each([true, false])('follow what the service says (%s) also for someone who may only read', async (supported) => {
    saying(supported, { status: 500 }, false);
    show();
    await until('but not change it');
    expect(drafts()).toEqual([]);
    expect(el.textContent!.includes('from Hive')).toBe(supported);
  });
  it('aren’t offered or counted where an older service refuses them all', async () => {
    others = [flowEntry];
    let asked: any;
    fort((method, path) => {
      if (path === `${FLOW_BASE}/capabilities`) return { status: 200, body: { ...flowCapabilitiesBody, bundles_supported: undefined } };
      return method === 'POST' && path === `${FLOW_BASE}/validate` ? { status: 200, body: { report: flowReport({ bundle_assignments: bundlesBody.bundles }) } } : undefined;
    });
    const inner = fetch;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => { if (init?.method === 'POST') asked = JSON.parse(String(init.body)); return inner(url, init); }));
    show('flow');
    await until('Can use');
    expect(asked.draft.policy.bundle_assignments.map((a: { bundle: string }) => a.bundle)).toEqual(bundlesBody.bundles.map((b) => b.name));
    expect(el.textContent).not.toContain('from Hive');
    press('Add access');
    expect(document.body.textContent).toContain('Flow can’t use bundles from Hive yet');
    expect(document.body.textContent).not.toContain('Bundle from Hive');
  });
  it('are offered when an older service only doesn’t know a new one yet', async () => {
    fort((method, path) => (method === 'POST' && path === `${BASE}/validate` ? refusing((i) => i === 0) : undefined));
    show();
    await until('Can use');
    press('Add access');
    expect(document.body.textContent).toContain('Bundle from Hive');
  });
});

describe('the History tab', () => {
  const NONE = 'Combine doesn’t keep a history here yet.';
  const open = async (answer: () => Answer | undefined) => {
    fort((_, path) => (path.startsWith(`${BASE}/revisions?`) ? answer() : undefined));
    show();
    await until('Can use');
    pick('history');
  };
  const pick = (value: string) => {
    el.querySelector('void-tabs')!.dispatchEvent(new CustomEvent('void-change', { detail: { value } }));
    flush();
  };
  const errors = () => el.querySelectorAll('void-banner[color="error"]').length;

  it.each([404, 405, 501])('says quietly that the service keeps no history (%i)', async (status) => {
    await open(() => ({ status }));
    await until(NONE);
    expect(errors()).toBe(0);
    expect(el.textContent).not.toContain('Try again');
  });
  it.each([403, 500, 502])('still shows a real error (%i)', async (status) => {
    await open(() => ({ status }));
    await until('Try again');
    expect(errors()).toBe(1);
    expect(el.textContent).not.toContain(NONE);
  });
  it('fills by itself once the service keeps one', async () => {
    let served = false;
    await open(() => (served ? undefined : { status: 404 }));
    await until(NONE);
    served = true;
    pick('access');
    pick('history');
    await until('Version 128');
    expect(el.textContent).not.toContain(NONE);
  });
});

describe('when something is missing', () => {
  it('says that it needs permission', async () => {
    fort((_, path) => (path === BASE ? { status: 403 } : undefined));
    show();
    await until('You don’t have permission to see who has access to Combine.');
  });
  it('shows what it can, and what is left out, without Hive', async () => {
    fort((_, path) => (path.includes('/hive/') ? { status: 502 } : undefined));
    show();
    await until('Can use');
    expect(el.textContent).toContain('Bundles from Hive couldn’t be loaded');
    expect(el.textContent).toContain('Teams couldn’t be loaded from Hive');
  });
  it('refuses a service that doesn’t serve the contract', async () => {
    fort();
    show('flow');
    await until('doesn’t share its permissions with Scope');
  });
  it('never guesses or leaves the service’s own prefix', () => {
    const at = (path?: string) => policyBase(FORT, { ...serviceEntry, enabled: true, display: 'nav', capability_base_paths: path ? { 'workfort.policy.v1': path } : {} });
    expect(at('/api/v1/policy/shared')).toBe(BASE);
    for (const path of [undefined, '/../hive/v1', '/v1?x', '/v1/', 'v1']) expect(at(path)).toBeNull();
  });
});
