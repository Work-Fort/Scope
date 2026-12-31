import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessModule } from '@workfort/ui/access';
import * as compiled from '@workfort/ui/access';
import { version as themeVersion } from '@voidable/theme/version';
import { compatibleSince, version as uiVersion } from '@voidable/ui/version';
import cases from '../../../../testdata/proto/contract-tests/pylon_shared_ui_manifest.json';
import { sharedUIManifest } from './shared-ui.fixture';
import { loadForts, resetFortsForTests } from './forts';
import { checkCompatible, checkLibrary, engine, forgetSharedUI, readManifest, selectInterface, sharedAccess, SharedUIError, type SharedUIProblem } from './shared-ui';

const built = { ui: uiVersion, theme: themeVersion };
const problemOf = (f: () => unknown): SharedUIProblem | 'none' => {
  try { f(); return 'none'; } catch (e) { return (e as SharedUIError).problem; }
};

describe('Proto’s cases', () => {
  it.each(cases.manifests.map((c) => [c.id, c] as const))('manifest: %s', (_, c) => {
    // Proto also refuses a malformed Voidable version. Scope only warns of it, so that the fort can still be administered.
    const accepted = c.valid || /^(ui|theme)-version-/.test(c.id);
    expect(problemOf(() => readManifest(c.body))).toBe(accepted ? 'none' : 'invalid');
  });
  it.each(cases.negotiation.map((c) => [c.id, c] as const))('interface: %s', (_, c) => {
    expect(selectInterface(c.shell, c.bundle, c.minimum)).toBe(c.selected);
  });
  it.each(cases.voidable.map((c) => [c.id, c] as const))('Voidable: %s', (_, c) => {
    expect(checkLibrary(c.built_with, { version: c.loaded, compatibleSince: c.compatible_since }) === 'ok').toBe(c.compatible);
  });
});

describe('a bundle and this Scope', () => {
  const host = (version: string, since: string | null) => ({ version, compatibleSince: since });
  const choose = (ui: string, theme: string, over = {}) => checkCompatible(
    readManifest(sharedUIManifest('', { ui, theme }, over)), 'access', { ui: host('0.74.0', '0.65.4'), theme: host('0.74.0', '0.65.4') },
  );
  const check = (ui: string, theme: string, over = {}) => problemOf(() => choose(ui, theme, over));

  it('SharedUILoadsWithWarningOnVoidableSkew: checks each Voidable package on its own, and only warns', () => {
    expect(choose('0.74.0', '0.65.4')).toEqual({ exportPath: './access', skew: null });
    for (const [version, skew] of [['0.75.0', 'scope-too-old'], ['0.65.3', 'fort-too-old'], ['0.0.0', 'unknown'], ['0.0.0-dev', 'unknown'], ['latest', 'unknown'], ['', 'unknown']] as const) {
      expect(choose(version, '0.74.0'), `ui ${version}`).toEqual({ exportPath: './access', skew });
      expect(choose('0.74.0', version), `theme ${version}`).toEqual({ exportPath: './access', skew });
    }
  });
  it('doesn’t know about a Scope whose Voidable is no release, even for the same version', () => {
    for (const v of ['0.0.0', '', 'latest']) expect(checkLibrary(v, host(v, v)), v).toBe('unknown');
    expect(checkLibrary('0.74.0', host('0.74.0', ''))).toBe('unknown');
  });
  it('says who has to update when no interface version is common', () => {
    expect(check('0.74.0', '0.74.0', { supported_shell_interface_versions: [2, 3] })).toBe('scope-too-old');
    expect(check('0.74.0', '0.74.0', { modules: [{ key: 'access', export_path: './access', min_shell_interface_version: 2 }] })).toBe('scope-too-old');
    expect(problemOf(() => checkCompatible(readManifest(sharedUIManifest('', built)), 'access', undefined, [2, 3]))).toBe('fort-too-old');
    expect(check('0.74.0', '0.74.0', { modules: [] })).toBe('fort-too-old');
  });
  it('knows the Voidable that is installed', () => {
    expect(checkLibrary(compatibleSince, host(uiVersion, compatibleSince))).toBe('ok');
  });
});

describe('loading', () => {
  const code = (name: string) => `export const name = '${name}';`;
  type Fort = { embedded?: boolean; pylon?: string; manifest?: () => Response | Promise<Response>; files?: Record<string, string> };
  let forts: Record<string, Fort>;
  let asked: string[];
  let ran: Array<[string, string]>;
  const modules = new Map<string, AccessModule>();

  /** A fort whose Pylon has a build with this entry script. */
  const delivers = (text: string, over: Record<string, unknown> = {}, served = text): Fort => {
    const manifest = sharedUIManifest(text, built, over);
    return { manifest: () => Response.json(manifest), files: { [`${manifest.asset_base_path}${manifest.entry_path}`]: served } };
  };
  /** Scope's host passes on that Pylon itself has no such page. */
  const olderPylon = () => new Response('not found', { status: 404, headers: { 'x-scope-shared-ui': 'not-delivered' } });
  const files = () => asked.filter((u) => u.includes('/shared-ui/builds/'));
  const problem = (fort = 'home') => sharedAccess(fort).then(() => 'none', (e: SharedUIError) => e.problem);

  beforeEach(() => {
    forgetSharedUI();
    resetFortsForTests();
    [asked, ran, forts] = [[], [], {}];
    modules.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, location.origin);
      asked.push(url.pathname);
      if (url.pathname === '/api/forts') return Response.json(Object.entries(forts).map(([name, f]) => ({ name, local: true, pylon: 'https://pylon.example', ...f })));
      expect(init.redirect).toBe('error');
      const [, name, path] = /^\/forts\/([^/]+)(\/api\/.*)$/.exec(url.pathname)!;
      const fort = forts[name!]!;
      if (path === '/api/shared-ui/manifest') return fort.manifest?.() ?? olderPylon();
      const file = fort.files?.[path!];
      return file === undefined ? new Response('gone', { status: 404 }) : new Response(file);
    }));
    vi.spyOn(engine, 'run').mockImplementation(async (url, integrity) => { ran.push([url, integrity]); });
    vi.spyOn(engine, 'open').mockImplementation(async (_, url) => {
      if (!modules.has(url)) modules.set(url, { mount: () => {}, unmount: () => {} });
      return modules.get(url);
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('shows an embedded fort the compiled copy and asks nothing of the shared UI', async () => {
    forts = { home: { ...delivers(code('a')), embedded: true } };
    const { module, from } = await sharedAccess('home');
    expect([module.mount, from]).toEqual([compiled.mount, 'embedded']);
    expect(asked).toEqual(['/api/forts']);
  });
  it('runs a connected fort’s build with its hash, once for the whole page', async () => {
    forts = { home: delivers(code('a')) };
    const [one, two] = await Promise.all([sharedAccess('home'), sharedAccess('home')]);
    expect(one).toBe(two);
    expect(one.from).toBe('delivered');
    const m = sharedUIManifest(code('a'), built);
    expect(ran).toEqual([[`${location.origin}/forts/home${m.asset_base_path}remoteEntry.js`, m.entry_integrity]]);
    expect(files()).toHaveLength(1);
  });
  it('keeps two forts, and an embedded one, apart', async () => {
    forts = { home: delivers(code('a')), work: delivers(code('b')), own: { embedded: true } };
    const [home, own, work] = [await sharedAccess('home'), await sharedAccess('own'), await sharedAccess('work')];
    expect(home.module).not.toBe(work.module);
    expect([home.from, own.from, work.from]).toEqual(['delivered', 'embedded', 'delivered']);
    expect(ran.map(([url]) => /forts\/(\w+)\/.*builds\/(\w+)/.exec(url)!.slice(1))).toEqual([
      ['home', sharedUIManifest(code('a'), built).build_id], ['work', sharedUIManifest(code('b'), built).build_id],
    ]);
    // The same build in two forts is loaded from each, with that fort's sign-in.
    forts.third = delivers(code('a'));
    expect((await sharedAccess('third')).module).not.toBe(home.module);
  });
  it('stays with its build when the fort is upgraded, rolled back or loses it', async () => {
    forts = { home: delivers(code('a')) };
    const first = await sharedAccess('home');
    for (const next of [delivers(code('b')), {}]) {
      forts.home = next;
      expect(await sharedAccess('home')).toBe(first);
    }
    expect(asked.filter((u) => u.endsWith('/manifest'))).toHaveLength(1);
  });
  it('refuses a connected fort that has none to deliver, until it does', async () => {
    forts = { home: {} };
    expect(await problem()).toBe('not-delivered');
    expect(files()).toEqual([]);
    forts.home = delivers(code('a'));
    const { module, from } = await sharedAccess('home');
    expect(from).toBe('delivered');
    expect(module.mount).not.toBe(compiled.mount);
  });
  it('takes only the 404 of the fort’s own Pylon for an older one, never Scope’s', async () => {
    forts = { older: {}, lost: { manifest: () => new Response('fort has no pylon', { status: 404 }) } };
    expect(await problem('older')).toBe('not-delivered');
    expect(await problem('lost')).toBe('unreachable');
    // Nothing was chosen for good: once Scope finds the fort, its own build is shown.
    forts.lost = delivers(code('a'));
    expect((await sharedAccess('lost')).from).toBe('delivered');
  });
  it('refuses a fort that Scope doesn’t list, without asking for its bundle', async () => {
    forts = { home: {} };
    expect(await problem('nowhere')).toBe('unknown-fort');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'no list' }));
    expect(await problem('home')).toBe('unreachable');
    expect(asked.filter((u) => u !== '/api/forts')).toEqual([]);
  });
  it.each([undefined, '', ' '])('refuses a listed fort without a Pylon (%j), and asks it nothing', async (pylon) => {
    forts = { home: { pylon } };
    expect(await problem()).toBe('not-delivered');
    expect(asked).toEqual(['/api/forts']);
  });
  it('sees a Pylon that the fort got after the page had read its list', async () => {
    forts = { home: { pylon: undefined } };
    await loadForts();
    expect(await problem()).toBe('not-delivered');
    forts.home = delivers(code('a'));
    expect((await sharedAccess('home')).from).toBe('delivered');
  });
  it.each([
    ['is newer than Scope’s Voidable', 'scope-too-old', { built_with_voidable_ui: '999.0.0' }],
    ['is from before the last breaking change', 'fort-too-old', { built_with_voidable_theme: '0.1.0' }],
    ['is made with no release', 'unknown', { built_with_voidable_ui: '0.0.0' }],
    ['doesn’t say its version', 'unknown', { built_with_voidable_ui: undefined }],
    ['has the same Voidable', null, {}],
  ] as const)('SharedUILoadsWithWarningOnVoidableSkew: loads a bundle that %s', async (_, skew, over) => {
    forts = { home: delivers(code('a'), over) };
    const got = await sharedAccess('home');
    expect([got.from, got.skew]).toEqual(['delivered', skew]);
    expect(got.module).toBe([...modules.values()][0]);
    expect(ran).toHaveLength(1);
  });
  it.each<[string, SharedUIProblem, Record<string, unknown>]>([
    ['a newer interface', 'scope-too-old', { supported_shell_interface_versions: [2] }],
    ['a newer interface, and Voidable skew too', 'scope-too-old', { supported_shell_interface_versions: [2], built_with_voidable_ui: '0.1.0' }],
    ['no interface', 'invalid', { supported_shell_interface_versions: [] }],
    ['a malformed entry_integrity', 'invalid', { entry_integrity: 'sha256-bad' }],
    ['a malformed entry_integrity, and Voidable skew too', 'invalid', { entry_integrity: 'sha256-bad', built_with_voidable_ui: '0.0.0' }],
  ])('SharedUIRefusesIncompatibleShellInterface: %s', async (_, want, over) => {
    forts = { home: delivers(code('a'), over) };
    expect(await problem()).toBe(want);
    expect(files()).toEqual([]);
    expect(ran).toEqual([]);
  });
  it('SharedUIRefusesIncompatibleShellInterface: bytes that don’t match entry_integrity, with Voidable skew too', async () => {
    forts = { home: delivers(code('a'), { built_with_voidable_ui: '0.1.0' }, code('changed')) };
    expect(await problem()).toBe('damaged');
    expect(ran).toEqual([]);
  });
  it.each<[string, SharedUIProblem, () => Fort]>([
    ['names another host', 'invalid', () => delivers(code('a'), { asset_base_path: 'https://elsewhere.example/' })],
    ['isn’t JSON', 'invalid', () => ({ manifest: () => new Response('<html>') })],
    ['needs a sign-in', 'signed-out', () => ({ manifest: () => new Response('', { status: 401 }) })],
    ['can’t be had', 'unreachable', () => ({ manifest: () => new Response('', { status: 502 }) })],
    ['can’t be reached', 'unreachable', () => ({ manifest: () => Promise.reject(new TypeError('offline')) })],
  ])('refuses a bundle that %s, before fetching any of it', async (_, want, fort) => {
    forts = { home: fort() };
    expect(await problem()).toBe(want);
    expect(files()).toEqual([]);
    expect(ran).toEqual([]);
  });
  it('never runs an entry with other bytes than the manifest says', async () => {
    forts = { home: delivers(code('a'), {}, code('changed')) };
    expect(await problem()).toBe('damaged');
    expect(ran).toEqual([]);
  });
  it('fails on a build that is gone, and gets the new one when tried again', async () => {
    const old = delivers(code('a'));
    forts = { home: { ...old, files: delivers(code('b')).files } };
    expect(await problem()).toBe('unreachable');
    expect(ran).toEqual([]);
    forts.home = delivers(code('b'));
    expect((await sharedAccess('home')).from).toBe('delivered');
    expect(ran.map(([url]) => url)).toEqual([expect.stringContaining(sharedUIManifest(code('b'), built).build_id)]);
  });
  it('fails when the browser refuses the script or it has no Access', async () => {
    forts = { home: delivers(code('a')) };
    vi.mocked(engine.run).mockRejectedValueOnce(new Error('integrity'));
    expect(await problem()).toBe('failed');
    expect(engine.open).not.toHaveBeenCalled();
    vi.mocked(engine.open).mockResolvedValueOnce({ mount: 1 });
    expect(await problem()).toBe('failed');
  });
  it('doesn’t guess when Scope can’t say what kind of fort it is', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
    expect(await problem()).toBe('unreachable');
  });
});
