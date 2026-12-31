// SPDX-License-Identifier: Apache-2.0
/**
 * The WorkFort UI that several hosts share, `@workfort/ui`: at first Access. An
 * embedded fort (its stack runs in Scope) always shows the copy compiled into Scope.
 * A connected fort shows the build that its Pylon delivers, as Proto's
 * `workfort/pylon/v1/shared_ui.proto` says: every check there is made before any of
 * the build's code is fetched, and its bytes have to match the manifest before they run.
 *
 * What a page has once chosen for a fort stays until the page is left (another fort is
 * another page), so there is never a mix of two builds. A connected fort without a build
 * that can be used is an error to show: it never gets the compiled copy. A build made
 * with another Voidable than Scope's is used all the same, with a warning: it must not
 * keep anyone from administering their fort.
 */
import { loadRemote, registerRemotes } from '@module-federation/runtime';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromWireJson, SharedUIManifestSchema, type SharedUIManifest } from '@workfort/proto';
import * as compiled from '@workfort/ui/access';
import type { AccessModule } from '@workfort/ui/access';
import { compatibleSince as themeSince, version as themeVersion } from '@voidable/theme/version';
import { compatibleSince as uiSince, version as uiVersion } from '@voidable/ui/version';
import { fetchForts, type FortInfo } from './api';
import { forts } from './forts';

/** The versions of the interface in `@workfort/ui` (`boundary.d.ts`) that Scope can use. */
export const SHELL_INTERFACE_VERSIONS: readonly number[] = [1];

export type SharedUIProblem = 'unknown-fort' | 'not-delivered' | 'unreachable' | 'signed-out' | 'invalid' | 'scope-too-old' | 'fort-too-old' | 'damaged' | 'failed';
const MESSAGES: Record<SharedUIProblem, string> = {
  'unknown-fort': 'The WorkFort application doesn’t know this fort, so it can’t open this page.',
  'not-delivered': 'This Fort does not provide Access settings.',
  unreachable: 'This page comes from your fort, which can’t be reached right now.',
  'signed-out': 'This page comes from your fort. Sign in again to open it.',
  invalid: 'Your fort offers this page in a form that the WorkFort application can’t use.',
  'scope-too-old': 'Your fort has a newer version of this page than the WorkFort application can show. Update the application.',
  'fort-too-old': 'Your fort has an older version of this page than the WorkFort application can show. Ask an administrator to update the fort.',
  damaged: 'This page arrived from your fort changed or damaged, so it wasn’t opened.',
  failed: 'This page didn’t start.',
};
export class SharedUIError extends Error {
  constructor(readonly problem: SharedUIProblem, cause?: unknown) {
    super(MESSAGES[problem], { cause });
    this.name = 'SharedUIError';
  }
}

// ---- Versions ----

const NUMBER = '(?:0|[1-9]\\d*)';
const IDENTIFIER = `(?:${NUMBER}|\\d*[A-Za-z-][\\dA-Za-z-]*)`;
/** Semantic Versioning 2.0.0, nothing looser. */
const SEMVER = new RegExp(`^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+[\\dA-Za-z-]+(?:\\.[\\dA-Za-z-]+)*)?$`);

const compareNumbers = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
/** SemVer precedence of two versions, or null when one is malformed. */
function compareVersions(a: string, b: string): number | null {
  const [x, y] = [SEMVER.exec(a), SEMVER.exec(b)];
  if (!x || !y) return null;
  for (const i of [1, 2, 3]) {
    const order = compareNumbers(x[i]!, y[i]!);
    if (order) return order;
  }
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const [p, q] = [x[4].split('.'), y[4].split('.')];
  for (let i = 0; i < Math.min(p.length, q.length); i += 1) {
    const [m, n] = [/^\d+$/.test(p[i]!), /^\d+$/.test(q[i]!)];
    const order = m && n ? compareNumbers(p[i]!, q[i]!) : m !== n ? (m ? -1 : 1) : p[i]! < q[i]! ? -1 : p[i]! > q[i]! ? 1 : 0;
    if (order) return order;
  }
  return p.length - q.length;
}

/** A library as it is loaded in this page. `compatibleSince` null: it doesn't say. */
export interface LoadedLibrary { version: string; compatibleSince: string | null }

/**
 * Whether a bundle built with `builtWith` works with the loaded library. A version
 * that is missing, malformed or `0.0.0` (a build that is no release) is `unknown`.
 */
export function checkLibrary(builtWith: string, loaded: LoadedLibrary): 'ok' | 'too-new' | 'too-old' | 'unknown' {
  const since = loaded.compatibleSince;
  const known = [builtWith, loaded.version, ...(since === null ? [] : [since])];
  if (known.some((v) => !SEMVER.test(v) || /^0\.0\.0(?![.\d])/.test(v))) return 'unknown';
  if (since !== null && compareVersions(since, loaded.version)! > 0) return 'unknown';
  if (compareVersions(builtWith, loaded.version)! > 0) return 'too-new';
  if (since === null) return builtWith === loaded.version ? 'ok' : 'too-old';
  return compareVersions(builtWith, since)! < 0 ? 'too-old' : 'ok';
}

/** The highest interface version that both sides have and that is at least `minimum`. */
export function selectInterface(shell: readonly number[], bundle: readonly number[], minimum: number): number | null {
  const common = shell.filter((v) => v >= minimum && bundle.includes(v));
  return common.length ? Math.max(...common) : null;
}

// ---- Manifest ----

const PATH = '[A-Za-z0-9_-][A-Za-z0-9._-]*(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*)*';
const ENTRY_PATH = new RegExp(`^${PATH}$`);
const EXPORT_PATH = new RegExp(`^\\./${PATH}$`);

/**
 * Reads the manifest. One broken rule makes all of it invalid: nothing is corrected or skipped.
 * The Voidable versions are no such rule: whatever they say, `checkCompatible` only warns of it.
 */
export function readManifest(body: unknown): SharedUIManifest {
  let m: SharedUIManifest;
  try {
    m = fromWireJson(SharedUIManifestSchema, body as Parameters<typeof fromWireJson>[1]);
  } catch (e) {
    throw new SharedUIError('invalid', e);
  }
  const versions = m.supportedShellInterfaceVersions;
  const keys = m.modules.map((x) => x.key);
  const rules: Record<string, boolean> = {
    build_id: /^[0-9a-f]{64}$/.test(m.buildId),
    asset_base_path: m.assetBasePath === `/api/shared-ui/builds/${m.buildId}/`,
    entry_path: ENTRY_PATH.test(m.entryPath),
    // 32 bytes: 43 characters, the last with two unused bits, and the padding.
    entry_integrity: /^sha256-[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(m.entryIntegrity),
    supported_shell_interface_versions: versions.length > 0 && versions.every((v) => v >= 1),
    modules: keys.every(Boolean) && new Set(keys).size === keys.length
      && m.modules.every((x) => EXPORT_PATH.test(x.exportPath) && x.minShellInterfaceVersion >= 1),
  };
  const broken = Object.keys(rules).filter((rule) => !rules[rule]);
  if (broken.length) throw new SharedUIError('invalid', new Error(`shared UI manifest: ${broken.join(', ')}`));
  return m;
}

export interface LoadedLibraries { ui: LoadedLibrary; theme: LoadedLibrary }
const LOADED: LoadedLibraries = {
  ui: { version: uiVersion, compatibleSince: uiSince },
  theme: { version: themeVersion, compatibleSince: themeSince },
};

/** How the Voidable that a build was made with differs from Scope's: which side is behind, if that is known. */
export type VoidableSkew = 'fort-too-old' | 'scope-too-old' | 'unknown';
const SKEW = { ok: null, 'too-old': 'fort-too-old', 'too-new': 'scope-too-old', unknown: 'unknown' } as const;

/** The export of module `key`, once the build suits this page. A Voidable skew is only something to warn of. */
export function checkCompatible(m: SharedUIManifest, key: string, loaded: LoadedLibraries = LOADED, shell = SHELL_INTERFACE_VERSIONS): { exportPath: string; skew: VoidableSkew | null } {
  const module = m.modules.find((x) => x.key === key);
  if (!module) throw new SharedUIError('fort-too-old', new Error(`no module ${key}`));
  const bundle = m.supportedShellInterfaceVersions;
  if (selectInterface(shell, bundle, module.minShellInterfaceVersion) === null) {
    const oldest = Math.max(module.minShellInterfaceVersion, Math.min(...bundle));
    throw new SharedUIError(oldest > Math.max(...shell) ? 'scope-too-old' : 'fort-too-old');
  }
  const skew = SKEW[checkLibrary(m.builtWithVoidableUi, loaded.ui)] ?? SKEW[checkLibrary(m.builtWithVoidableTheme, loaded.theme)];
  return { exportPath: module.exportPath, skew };
}

// ---- Loading ----

async function get(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, credentials: 'same-origin', redirect: 'error' });
  } catch (e) {
    throw new SharedUIError('unreachable', e);
  }
  if (res.status === 401 || res.status === 403) throw new SharedUIError('signed-out');
  return res;
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** What has to run in a browser; tests replace it. */
export const engine = {
  /**
   * Runs the module script at `url` only if the browser, too, finds that its bytes match
   * `integrity`. The `import()` of the same URL later gets this very module.
   */
  run: (url: string, integrity: string): Promise<void> => new Promise((resolve, reject) => {
    const script = Object.assign(document.createElement('script'), { type: 'module', src: url, integrity });
    script.addEventListener('load', () => { script.remove(); resolve(); });
    script.addEventListener('error', () => { script.remove(); reject(new Error(`${url} didn’t load`)); });
    document.head.append(script);
  }),
  /** Module Federation gives the entry Scope's own Voidable, so nothing is defined twice. */
  open: async (name: string, url: string, exportPath: string): Promise<unknown> => {
    registerRemotes([{ name, entry: url, type: 'module' }]);
    return loadRemote(`${name}/${exportPath.slice(2)}`);
  },
};

/** Scope's host sets it when the 404 is the fort's own Pylon's (`sharedui.go`), and on no other answer. */
const NOT_DELIVERED = 'x-scope-shared-ui';

/** The fort's own build. */
async function deliver(fort: string): Promise<Pick<SharedAccess, 'module' | 'skew'>> {
  const root = `/forts/${encodeURIComponent(fort)}`;
  const res = await get(`${root}/api/shared-ui/manifest`, { cache: 'no-store', headers: { accept: 'application/json' } });
  if (res.status === 404 && res.headers.get(NOT_DELIVERED) === 'not-delivered') throw new SharedUIError('not-delivered');
  if (!res.ok) throw new SharedUIError('unreachable', new Error(`manifest: ${res.status}`));
  const body: unknown = await res.json().catch((e) => { throw new SharedUIError('invalid', e); });
  const manifest = readManifest(body);
  const { exportPath, skew } = checkCompatible(manifest, 'access');

  // Its own chunks, if it ever has some, are relative to this address: so to this build.
  const url = new URL(`${root}${manifest.assetBasePath}${manifest.entryPath}`, location.origin).href;
  // The browser checks the hash as well, but can't say why it refused, and may remember that.
  const entry = await get(url, {});
  // Not there: the fort was updated since the manifest. Trying again gets the new one.
  if (!entry.ok) throw new SharedUIError('unreachable', new Error(`entry: ${entry.status}`));
  const bytes = await entry.arrayBuffer().catch((e) => { throw new SharedUIError('unreachable', e); });
  if (`sha256-${base64(sha256(new Uint8Array(bytes)))}` !== manifest.entryIntegrity) throw new SharedUIError('damaged');
  try {
    await engine.run(url, manifest.entryIntegrity);
    // One name for each fort and build, as Module Federation keeps what it loaded by name.
    const module = await engine.open(`shared_ui_${manifest.buildId}_${encodeURIComponent(fort)}`, url, exportPath) as AccessModule | null;
    if (typeof module?.mount !== 'function' || typeof module.unmount !== 'function') throw new Error('no mount and unmount');
    return { module, skew };
  } catch (e) {
    throw new SharedUIError('failed', e);
  }
}

export interface SharedAccess {
  module: AccessModule;
  /** `embedded`: the compiled copy, for an embedded fort. `delivered`: from the fort's Pylon. */
  from: 'embedded' | 'delivered';
  /** To warn of, above the UI. */
  skew: VoidableSkew | null;
}

/** What Scope's host says of the fort. One that it doesn't list is an error, not a connected fort. */
async function infoOf(fort: string): Promise<FortInfo> {
  const find = (list: FortInfo[]) => list.find((f) => f.name === fort);
  const known = find(forts());
  // One without a Pylon is looked up again, as it may have got one since the list was read.
  if (known && (known.embedded === true || known.pylon?.trim())) return known;
  const list: unknown = await fetchForts().catch((e) => { throw new SharedUIError('unreachable', e); });
  if (!Array.isArray(list)) throw new SharedUIError('unreachable', new Error('no list of forts'));
  const info = find(list);
  if (!info) throw new SharedUIError('unknown-fort');
  return info;
}

const chosen = new Map<string, Promise<SharedAccess>>();

/** The Access UI for `fort`: chosen once in the life of the page. Only a failure is tried again. */
export function sharedAccess(fort: string): Promise<SharedAccess> {
  let choice = chosen.get(fort);
  if (!choice) {
    choice = (async (): Promise<SharedAccess> => {
      const info = await infoOf(fort);
      if (info.embedded === true) return { module: compiled, from: 'embedded', skew: null };
      if (!info.pylon?.trim()) throw new SharedUIError('not-delivered');
      return { ...(await deliver(fort)), from: 'delivered' };
    })();
    chosen.set(fort, choice);
    choice.catch((e) => {
      console.error('The shared UI wasn’t loaded', e, (e as Error).cause ?? '');
      chosen.delete(fort);
    });
  }
  return choice;
}

/** For tests: as in a new page. */
export function forgetSharedUI(): void {
  chosen.clear();
}
