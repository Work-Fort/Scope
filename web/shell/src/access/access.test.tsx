import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import type { AccessModule, AccessProps } from '@workfort/ui/access';
import * as shared from '../lib/shared-ui';
import { hasPendingWork } from '../lib/updates';
import { answerRead, BASE, FORT, serviceEntry } from './fixture';
import { policyBase } from './api';
import { mount, unmount } from './embed';

const BROKEN = "This Fort's UI could not be displayed.";
let el: HTMLElement;
beforeEach(() => { el = document.createElement('div'); document.body.append(el); shared.forgetSharedUI(); });
afterEach(() => { unmount(el); el.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const until = (check: () => void) => vi.waitFor(() => { flush(); check(); }, { timeout: 5000 });
const says = (text: string) => until(() => expect(el.textContent).toContain(text));

describe('the adapter for apps', () => {
  /** A delivered module that writes down what it is told. */
  const fake = () => {
    const log: string[] = [];
    let given: AccessProps;
    const module: AccessModule = {
      mount: (at, props) => { given = props; log.push(`mount ${props.fort}/${'service' in props && props.service}`); at.textContent = 'the editor'; },
      unmount: (at) => { log.push('unmount'); at.textContent = ''; given.onBusyChange?.(false); },
    };
    return { log, module, busy: (now: boolean) => { given.onBusyChange!(now); flush(); } };
  };
  const later = () => {
    let [give, fail] = [(_: shared.SharedAccess) => {}, (_: Error) => {}];
    return { promise: new Promise<shared.SharedAccess>((r, j) => { [give, fail] = [r, j]; }), give: (m: AccessModule) => give({ module: m, from: 'delivered', skew: null }), fail: (e: Error) => fail(e) };
  };
  const settle = async () => { await new Promise((r) => setTimeout(r, 20)); flush(); };

  it('shows the fort’s editor, and removes it', async () => {
    const { log, module } = fake();
    vi.spyOn(shared, 'sharedAccess').mockResolvedValue({ module, from: 'delivered', skew: null });
    mount(el, { fort: 'home', service: 'archive' });
    await says('the editor');
    expect(el.textContent).toBe('the editor');
    unmount(el);
    expect(el.childNodes).toHaveLength(0);
    expect(log).toEqual(['mount home/archive', 'unmount']);
    unmount(el);
  });
  it('mounts nothing when it was removed while the code was loading', async () => {
    const [{ log, module }, load] = [fake(), later()];
    vi.spyOn(shared, 'sharedAccess').mockReturnValue(load.promise);
    mount(el, { fort: 'home', service: 'archive' });
    flush();
    unmount(el);
    load.give(module);
    await settle();
    expect(log).toEqual([]);
    expect(el.childNodes).toHaveLength(0);
  });
  it('shows only the last of two mounts, whichever loads first', async () => {
    const [{ log, module }, slow, quick] = [fake(), later(), later()];
    vi.spyOn(shared, 'sharedAccess').mockReturnValueOnce(slow.promise).mockReturnValueOnce(quick.promise);
    mount(el, { fort: 'home', service: 'archive' });
    flush();
    mount(el, { fort: 'work', service: 'machines' });
    flush();
    quick.give(module);
    await says('the editor');
    slow.give(module);
    await settle();
    expect(log).toEqual(['mount work/machines']);
  });
  it('says nothing about a failure after it was removed', async () => {
    const load = later();
    vi.spyOn(shared, 'sharedAccess').mockReturnValue(load.promise);
    mount(el, { fort: 'home', service: 'archive' });
    flush();
    unmount(el);
    load.fail(new shared.SharedUIError('failed'));
    await settle();
    expect(el.childNodes).toHaveLength(0);
  });
  it('keeps the page from reloading while there are unsaved changes', async () => {
    const { module, busy } = fake();
    vi.spyOn(shared, 'sharedAccess').mockResolvedValue({ module, from: 'delivered', skew: null });
    mount(el, { fort: 'home', service: 'archive' });
    await says('the editor');
    expect(hasPendingWork()).toBe(false);
    busy(true);
    expect(hasPendingWork()).toBe(true);
    busy(false);
    expect(hasPendingWork()).toBe(false);
  });
  it('also does so for a draft that outlives the page, until that is back and done', async () => {
    const { module, busy } = fake();
    vi.spyOn(shared, 'sharedAccess').mockResolvedValue({ module, from: 'delivered', skew: null });
    mount(el, { fort: 'home', service: 'archive' });
    await says('the editor');
    busy(true);
    unmount(el);
    expect(el.childNodes).toHaveLength(0);
    expect(hasPendingWork()).toBe(true);
    mount(el, { fort: 'home', service: 'archive' });
    await says('the editor');
    busy(true);
    expect(hasPendingWork()).toBe(true);
    busy(false);
    unmount(el);
    expect(hasPendingWork()).toBe(false);
  });
  const retry = () => [...el.querySelectorAll('void-button')].find((b) => b.textContent === 'Try again')!.dispatchEvent(new CustomEvent('void-click'));
  it('keeps doing so when that page fails to come back, until the draft is discarded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { module, busy } = fake();
    const load = vi.spyOn(shared, 'sharedAccess').mockResolvedValue({ module, from: 'delivered', skew: null });
    const open = () => mount(el, { fort: 'home', service: 'archive' });
    open();
    await says('the editor');
    busy(true);
    unmount(el);

    // Its code can't be had; then it is there, but fails to start, and says that nothing is unsaved as it is cleaned up.
    load.mockRejectedValueOnce(new shared.SharedUIError('unreachable'));
    open();
    await says('can’t be reached');
    expect(hasPendingWork()).toBe(true);
    let given: AccessProps;
    load.mockResolvedValueOnce({
      module: { mount: (_, props) => { given = props; throw new Error('broken'); }, unmount: () => given.onBusyChange?.(false) }, from: 'delivered', skew: null,
    });
    retry();
    await says(BROKEN);
    expect(hasPendingWork()).toBe(true);
    unmount(el);
    expect(hasPendingWork()).toBe(true);

    // Left again before the editor has loaded the draft and said so.
    open();
    await says('the editor');
    expect(hasPendingWork()).toBe(true);
    unmount(el);
    expect(hasPendingWork()).toBe(true);

    load.mockRejectedValueOnce(new shared.SharedUIError('unreachable'));
    open();
    await says('can’t be reached');
    retry();
    await says('the editor');
    busy(true);
    expect(hasPendingWork()).toBe(true);
    busy(false); // Discarded.
    expect(hasPendingWork()).toBe(false);
    unmount(el);
    expect(hasPendingWork()).toBe(false);
  });
  it('says what is wrong with the fort’s build, never shows another, and tries again', async () => {
    const { module } = fake();
    vi.spyOn(shared, 'sharedAccess').mockRejectedValueOnce(new shared.SharedUIError('scope-too-old')).mockResolvedValueOnce({ module, from: 'delivered', skew: null });
    mount(el, { fort: 'home', service: 'archive' });
    await says('Update the application.');
    expect(el.querySelector('.access-editor')).toBeNull();
    retry();
    await says('the editor');
    expect(el.querySelector('void-banner')).toBeNull();
  });
  it('shows a build that fails to start as an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(shared, 'sharedAccess').mockResolvedValue({ module: { mount: () => { throw new Error('broken'); }, unmount: () => {} }, from: 'delivered', skew: null });
    mount(el, { fort: 'home', service: 'archive' });
    await says(BROKEN);
  });
  it.each([
    ['fort-too-old', 'This Fort uses an older UI version. Some controls may look unusual until the Fort is updated.'],
    ['scope-too-old', 'This Fort uses a newer UI version. Some controls may look unusual until the WorkFort application is updated.'],
    ['unknown', 'This Fort did not report a matching UI version. Some controls may look unusual.'],
  ] as const)('SharedUILoadsWithWarningOnVoidableSkew: %s', async (skew, text) => {
    const { log, module } = fake();
    vi.spyOn(shared, 'sharedAccess').mockResolvedValue({ module, from: 'delivered', skew });
    mount(el, { fort: 'home', service: 'archive' });
    await says('the editor');
    const banner = el.querySelector('void-banner[data-voidable-skew]')!;
    expect(banner.getAttribute('color')).toBe('warning');
    expect(banner.querySelector('void-banner-title')!.textContent).toBe('UI version mismatch');
    expect(banner.querySelector('void-banner-description')!.textContent).toBe(text);
    // Above the editor, which is there without anything to confirm first.
    const editor = [...el.querySelectorAll('div')].find((d) => d.textContent === 'the editor')!;
    expect(banner.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(el.querySelector('void-button')).toBeNull();
    expect(log).toEqual(['mount home/archive']);
  });
  it('SharedUIFallsBackWhenSkewedBundleThrows: shows an error, leaves nothing behind, and can be tried again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken: AccessModule = {
      mount: (at) => { at.textContent = 'half an editor'; throw new Error('broken'); },
      unmount: () => { throw new Error('broken as well'); },
    };
    const { module } = fake();
    vi.spyOn(shared, 'sharedAccess')
      .mockResolvedValueOnce({ module: broken, from: 'delivered', skew: 'fort-too-old' })
      .mockResolvedValue({ module, from: 'delivered', skew: 'fort-too-old' });
    mount(el, { fort: 'home', service: 'archive' });
    await says(BROKEN);
    expect(el.textContent).not.toContain('half an editor');
    expect(el.querySelector('[data-voidable-skew]')).toBeNull();
    retry();
    await says('the editor');
    expect(el.textContent).not.toContain(BROKEN);
    expect(el.querySelector('[data-voidable-skew]')).not.toBeNull();
  });
  it('SharedUIFallsBackWhenSkewedBundleThrows: also when it can’t be removed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const module: AccessModule = { mount: (at) => { at.textContent = 'the editor'; }, unmount: () => { throw new Error('broken'); } };
    vi.spyOn(shared, 'sharedAccess').mockResolvedValue({ module, from: 'delivered', skew: 'unknown' });
    mount(el, { fort: 'home', service: 'archive' });
    await says('the editor');
    expect(() => unmount(el)).not.toThrow();
    expect(el.childNodes).toHaveLength(0);
  });
});

describe('the compiled copy', () => {
  const fort = (embedded: boolean, { listed = true, older = true, pylon = 'https://pylon.example' as string | null } = {}) => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      calls.push(input);
      if (input === '/api/forts') return Response.json(listed ? [{ name: FORT, local: true, pylon: pylon ?? undefined, embedded }] : []);
      if (input === `/forts/${FORT}/api/shared-ui/manifest` && older) return new Response('', { status: 404, headers: { 'x-scope-shared-ui': 'not-delivered' } });
      if (input === `/forts/${FORT}/api/services`) return Response.json({ services: [serviceEntry] });
      if (input === `${BASE}/validate`) return Response.json({ report: { valid: true } });
      const body = (init?.method ?? 'GET') === 'GET' ? answerRead(input) : undefined;
      return body ? Response.json(body) : new Response('no such route', { status: 404 });
    }));
    return calls;
  };
  it('works in an embedded fort, which is never asked for a bundle', async () => {
    const calls = fort(true);
    mount(el, { fort: FORT, service: 'combine' });
    await says('Can use');
    expect(calls.filter((c) => c.includes('shared-ui'))).toEqual([]);
    expect(el.querySelector('void-banner')).toBeNull();
  });
  it.each([
    ['a connected fort has no bundle', {}, 'This Fort does not provide Access settings.'],
    ['a connected fort has no Pylon', { pylon: null }, 'This Fort does not provide Access settings.'],
    ['Scope can’t look the fort up', { older: false }, 'can’t be reached right now'],
    ['Scope doesn’t know the fort', { listed: false }, 'doesn’t know this fort'],
  ])('is not shown when %s', async (_, how, text) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = fort(false, how);
    mount(el, { fort: FORT, service: 'combine' });
    await says(text);
    expect([...el.querySelectorAll('void-button')].map((b) => b.textContent)).toEqual(['Try again']);
    expect(el.querySelector('.access-editor')).toBeNull();
    expect(calls).not.toContain(`/forts/${FORT}/api/services`); // No editor started.
  });
});

describe('where a service serves its permissions', () => {
  it('is only what the service says, below its own prefix', () => {
    const at = (path?: string) => policyBase('home', { ...serviceEntry, enabled: true, ui: true, capability_base_paths: path === undefined ? undefined : { 'workfort.policy.v1': path } } as never);
    expect(at('/api/v1/policy/shared')).toBe(BASE);
    expect([at(), at('/../hive/v1'), at('/v1/')]).toEqual([null, null, null]);
  });
});
