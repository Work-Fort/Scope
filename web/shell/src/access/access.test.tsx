import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { answerRead, BASE, FORT, serviceEntry } from './fixture';
import { policyBase } from './api';
import { mount, unmount } from './embed';

const gate = vi.hoisted(() => ({ open: true }));
vi.mock('./contract', () => ({ readsExplicitOnly: () => gate.open, isExplicitOnly: () => false }));

type Answer = { status: number; body?: unknown };
let el: HTMLElement;
let calls: string[];
/** Answers reads from the fixture unless `over` has something else to say. */
function fort(over: (method: string, path: string) => Answer | undefined = () => undefined, canReplace = true) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const [url, method] = [String(input), init?.method ?? 'GET'];
    calls.push(`${method} ${url}`);
    const own = over(method, url);
    if (own) return new Response(own.body === undefined ? null : JSON.stringify(own.body), { status: own.status });
    if (url === `/forts/${FORT}/api/services`) return Response.json({ services: [serviceEntry] });
    const body = method === 'GET' ? answerRead(url, canReplace) : undefined;
    return body ? Response.json(body) : new Response('no such route', { status: 404 });
  }));
}
const show = (service = 'combine') => { el = document.createElement('div'); document.body.append(el); mount(el, { fort: FORT, service }); };
const until = (text: string) => vi.waitFor(() => { flush(); expect(el.textContent).toContain(text); }, { timeout: 5000 });
const adds = () => [...el.querySelectorAll('void-button')].some((b) => b.textContent === 'Add access');

beforeEach(() => { gate.open = true; });
afterEach(() => { unmount(el); el.remove(); vi.unstubAllGlobals(); });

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
  it('does not until the contract can mark explicit-only capabilities', async () => {
    gate.open = false;
    fort(() => undefined);
    show();
    await until('isn’t available in this version of Scope yet');
    expect(adds()).toBe(false);
    expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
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
