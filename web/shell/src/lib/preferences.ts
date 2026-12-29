/**
 * Synced per-user UI preferences, exposed to service remotes as
 * `window.__WORKFORT_PREFERENCES__` (see docs/frontend/service-contract.md).
 *
 * Each app keeps its preferences in a namespace (`^[a-z][a-z0-9-]{0,62}$`)
 * holding one JSON object. Reads are synchronous from a local cache (`shell-storage.ts`)
 * keyed by `(fort, namespace)`, so a remote can lay itself out on first paint
 * without a flash. Writes apply an RFC 7396 merge patch to the cache at once,
 * notify subscribers, and are written through (debounced) to Hive's
 * `/v1/me/preferences/{ns}` through the fort's API proxy.
 *
 * Hive is used only when it is discovered and connected in the active fort and
 * the session is signed in. Without it (local mode, offline, a pre-preferences
 * Hive answering 404) the cache simply stays local, without errors or banners.
 */
import { shellStorage } from './shell-storage';

/** Namespace rule shared with Hive. */
export const PREFERENCES_NAMESPACE_RE = /^[a-z][a-z0-9-]{0,62}$/;
/** Largest value Hive stores, in bytes of JSON after merging. */
export const PREFERENCES_MAX_BYTES = 16 * 1024;
/** Write-through debounce. */
export const PREFERENCES_DEBOUNCE_MS = 400;
/** Minimum time between focus / visibility revalidations. */
export const PREFERENCES_REVALIDATE_MS = 5_000;

const STORAGE_PREFIX = 'workfort:prefs:';

type Json = Record<string, unknown>;

export interface WorkFortPreferencesBridge {
  /** Synchronous read of `namespace` in the active fort (`{}` when unset or invalid). */
  get<T = Record<string, unknown>>(namespace: string): T;
  /**
   * Applies an RFC 7396 merge patch (`null` deletes a key) locally at once,
   * then writes it through to Hive (debounced, or at once with `immediate`).
   * Resolves when the write-through settled; never rejects for network errors.
   * Rejects a `TypeError` for an invalid namespace or patch and a `RangeError`
   * when the merged value would exceed 16 KiB (nothing changes then).
   */
  patch(
    namespace: string,
    partial: Record<string, unknown>,
    options?: { immediate?: boolean },
  ): Promise<void>;
  /** Clears `namespace` locally and in Hive. */
  reset(namespace: string): Promise<void>;
  /** Called with the new value whenever `namespace` changes (locally, remotely or by a fort switch). */
  subscribe(namespace: string, cb: (value: Record<string, unknown>) => void): () => void;
}

declare global {
  interface Window {
    __WORKFORT_PREFERENCES__?: WorkFortPreferencesBridge;
  }
}

/** Where the bridge learns the active fort, its services and the session. */
export interface PreferenceSources {
  fort: () => string;
  services: () => ReadonlyArray<{ name: string; connected?: boolean; enabled?: boolean }>;
  /** True once the session is signed in (or needs no sign-in). */
  authenticated: () => boolean;
  /** Fires on fort switch, service list and session changes. */
  subscribe?: (cb: () => void) => () => void;
}

// --- JSON helpers ---------------------------------------------------------------

function isPlainObject(value: unknown): value is Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** RFC 7396: applies `patch` to `target`, returning a new object. */
export function applyMergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return clone(patch);
  const out: Json = isPlainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = applyMergePatch(out[key], value);
  }
  return out;
}

/** Composes two merge patches into one equivalent to applying `a` then `b`. */
function composePatches(a: Json, b: Json): Json {
  const out: Json = { ...a };
  for (const [key, value] of Object.entries(b)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key])
      ? composePatches(out[key] as Json, value)
      : clone(value);
  }
  return out;
}

/**
 * True when `b` merges an object into a key `a` deletes or replaces with a
 * scalar: one merge patch cannot say "drop the old object, then merge", so `a`
 * must be sent first.
 */
function patchesConflict(a: Json, b: Json): boolean {
  for (const [key, value] of Object.entries(b)) {
    if (!isPlainObject(value) || !(key in a)) continue;
    const prev = a[key];
    if (!isPlainObject(prev)) return true;
    if (patchesConflict(prev, value)) return true;
  }
  return false;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

// --- State ----------------------------------------------------------------------

interface Pending {
  patch: Json;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: Array<() => void>;
}

/** Remote (Hive) state of one fort; replaced on fort switch and sign-out. */
interface Remote {
  fort: string;
  listEtag: string | null;
  revisions: Map<string, number>;
  pending: Map<string, Pending>;
  /** Per-namespace write chain, so writes of one namespace never overlap. */
  chains: Map<string, Promise<void>>;
  inflight: Map<string, number>;
  /** Namespaces reset while Hive was unreachable: `DELETE` on the next flush. */
  resets: Set<string>;
  /** Hive answered 404: it has no preferences API. */
  unsupported: boolean;
  hydrated: boolean;
  hydrating: Promise<void> | null;
  lastRevalidate: number;
}

let sources: PreferenceSources | null = null;
let remote: Remote = newRemote('');
const memory = new Map<string, Json>();
const listeners = new Map<string, Set<(value: Json) => void>>();

function newRemote(fort: string): Remote {
  return {
    fort,
    listEtag: null,
    revisions: new Map(),
    pending: new Map(),
    chains: new Map(),
    inflight: new Map(),
    resets: new Set(),
    unsupported: false,
    hydrated: false,
    hydrating: null,
    lastRevalidate: 0,
  };
}

/** The fort of the shell store, else of a `/forts/<fort>` pathname (first paint). */
function currentFort(): string {
  try {
    const fort = sources?.fort();
    if (fort) return fort;
  } catch {
    // Fall through to the pathname.
  }
  if (typeof window === 'undefined') return '';
  const match = window.location.pathname.match(/^\/forts\/([^/]+)/);
  if (!match?.[1]) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function storageKey(fort: string, ns: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(fort)}:${ns}`;
}

/** Deletes this device's copy of a removed fort's preferences. */
export function forgetPreferences(fort: string): void {
  const prefix = storageKey(fort, '');
  for (const key of [...memory.keys()]) if (key.startsWith(prefix)) memory.delete(key);
  for (const key of shellStorage.keys(prefix)) shellStorage.removeItem(key);
}

function readCache(fort: string, ns: string): Json {
  const key = storageKey(fort, ns);
  const cached = memory.get(key);
  if (cached) return cached;
  let value: Json = {};
  try {
    const raw = shellStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (isPlainObject(parsed)) value = parsed;
  } catch {
    // Unavailable or corrupt storage: start empty.
  }
  memory.set(key, value);
  return value;
}

function writeCache(fort: string, ns: string, value: Json): void {
  const key = storageKey(fort, ns);
  memory.set(key, value);
  try {
    if (Object.keys(value).length === 0) shellStorage.removeItem(key);
    else shellStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Quota or private mode: the in-memory copy still serves this session.
  }
}

function notify(ns: string, value: Json): void {
  const set = listeners.get(ns);
  if (!set) return;
  for (const cb of [...set]) {
    try {
      cb(clone(value));
    } catch (err) {
      console.error(err);
    }
  }
}

/** Writes the cache of the active fort and notifies when the value changed. */
function setValue(fort: string, ns: string, value: Json): void {
  const prev = readCache(fort, ns);
  writeCache(fort, ns, value);
  if (fort === currentFort() && !sameJson(prev, value)) notify(ns, value);
}

// --- Hive -----------------------------------------------------------------------

function hiveReady(r: Remote): boolean {
  if (!sources || r.unsupported || !r.fort || r.fort !== currentFort()) return false;
  try {
    if (!sources.authenticated()) return false;
    return sources
      .services()
      .some((s) => s.name === 'hive' && s.connected === true && s.enabled !== false);
  } catch {
    return false;
  }
}

function prefsUrl(fort: string, ns?: string): string {
  const base = `/forts/${encodeURIComponent(fort)}/api/hive/v1/me/preferences`;
  return ns ? `${base}/${ns}` : base;
}

interface RemoteDoc {
  value: Json;
  revision: number;
}

function parseDoc(body: unknown): RemoteDoc | null {
  if (!isPlainObject(body) || !isPlainObject(body.value)) return null;
  const revision = typeof body.revision === 'number' ? body.revision : 0;
  return { value: body.value, revision };
}

async function safeFetch(url: string, init?: RequestInit): Promise<Response | null> {
  try {
    return await window.fetch(url, init);
  } catch {
    return null;
  }
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Applies a server document of `ns` unless a local write of it is in flight. */
function applyRemote(r: Remote, ns: string, doc: RemoteDoc): void {
  if ((r.inflight.get(ns) ?? 0) > 0 || r.resets.has(ns)) return;
  const known = r.revisions.get(ns);
  if (known !== undefined && doc.revision <= known && r.hydrated) return;
  r.revisions.set(ns, doc.revision);
  const pending = r.pending.get(ns);
  const value = pending ? (applyMergePatch(doc.value, pending.patch) as Json) : doc.value;
  setValue(r.fort, ns, value);
}

/** Applies `GET /v1/me/preferences`, clearing namespaces reset elsewhere. */
async function applyList(r: Remote, res: Response): Promise<void> {
  const body = await readJson(res);
  if (r !== remote) return;
  const prefs = isPlainObject(body) && isPlainObject(body.preferences) ? body.preferences : null;
  if (!prefs) return;
  r.listEtag = res.headers.get('ETag');
  for (const [ns, raw] of Object.entries(prefs)) {
    if (!PREFERENCES_NAMESPACE_RE.test(ns)) continue;
    const doc = parseDoc(raw);
    if (doc) applyRemote(r, ns, doc);
  }
  for (const [ns, rev] of [...r.revisions]) {
    if (ns in prefs || rev === 0) continue;
    if ((r.inflight.get(ns) ?? 0) > 0 || r.pending.has(ns) || r.resets.has(ns)) continue;
    r.revisions.set(ns, 0);
    setValue(r.fort, ns, {});
  }
  r.hydrated = true;
}

async function fetchList(r: Remote, conditional: boolean): Promise<void> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (conditional && r.listEtag) headers['If-None-Match'] = r.listEtag;
  const res = await safeFetch(prefsUrl(r.fort), { headers });
  if (r !== remote || !res) return;
  if (res.status === 404) {
    r.unsupported = true;
    return;
  }
  if (res.status === 304 || !res.ok) return;
  await applyList(r, res);
}

/** Loads every namespace once per fort session, when Hive is reachable. */
function hydrate(r: Remote): Promise<void> {
  if (r.hydrated || !hiveReady(r)) return Promise.resolve();
  if (!r.hydrating) {
    r.lastRevalidate = Date.now();
    r.hydrating = fetchList(r, false).finally(() => {
      r.hydrating = null;
      void flushAll(r);
    });
  }
  return r.hydrating;
}

/** Re-reads Hive on focus / visibility, at most every few seconds. */
export function revalidatePreferences(force = false): Promise<void> {
  const r = remote;
  if (!hiveReady(r)) return Promise.resolve();
  if (!r.hydrated) return hydrate(r);
  const now = Date.now();
  if (!force && now - r.lastRevalidate < PREFERENCES_REVALIDATE_MS) return Promise.resolve();
  r.lastRevalidate = now;
  // Our own queued writes land first, so the read sees them.
  return flushAll(r).then(() => fetchList(r, true));
}

async function fetchNamespace(r: Remote, ns: string): Promise<RemoteDoc | null> {
  const res = await safeFetch(prefsUrl(r.fort, ns), { headers: { Accept: 'application/json' } });
  if (!res || !res.ok) return null;
  return parseDoc(await readJson(res));
}

function sendPatch(r: Remote, ns: string, patch: Json): Promise<Response | null> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/merge-patch+json',
    Accept: 'application/json',
  };
  const rev = r.revisions.get(ns);
  if (rev !== undefined && rev > 0) headers['If-Match'] = `"${rev}"`;
  return safeFetch(prefsUrl(r.fort, ns), {
    method: 'PATCH',
    headers,
    body: JSON.stringify(patch),
  });
}

/** Stores the document Hive returned for our write, keeping newer local edits. */
async function acceptWrite(r: Remote, ns: string, res: Response): Promise<void> {
  const doc = parseDoc(await readJson(res));
  if (r !== remote || !doc) return;
  r.revisions.set(ns, doc.revision);
  const pending = r.pending.get(ns);
  setValue(r.fort, ns, pending ? (applyMergePatch(doc.value, pending.patch) as Json) : doc.value);
}

/** Puts a patch that could not be sent back in front of newer pending edits. */
function requeue(r: Remote, ns: string, patch: Json): void {
  const pending = r.pending.get(ns);
  if (pending) pending.patch = composePatches(patch, pending.patch);
  else r.pending.set(ns, { patch, timer: null, waiters: [] });
}

/**
 * Sends one patch. `detached` is for the edits of a fort just switched away
 * from: they go to that fort if its Hive was reachable, without touching the
 * state of the new one.
 */
async function writeThrough(r: Remote, ns: string, patch: Json, detached = false): Promise<void> {
  if (!(detached ? r.hydrated && !r.unsupported : hiveReady(r))) {
    // Not reachable now: keep the edit for the next flush (hydrate, focus).
    if (r === remote && sources && !r.unsupported) requeue(r, ns, patch);
    return;
  }
  r.inflight.set(ns, (r.inflight.get(ns) ?? 0) + 1);
  try {
    let res = await sendPatch(r, ns, patch);
    if (r !== remote) return;
    if (res?.status === 412) {
      const doc = await fetchNamespace(r, ns);
      if (r !== remote) return;
      if (doc) r.revisions.set(ns, doc.revision);
      res = await sendPatch(r, ns, patch);
      if (r !== remote) return;
    }
    if (!res) {
      requeue(r, ns, patch);
    } else if (res.ok) {
      await acceptWrite(r, ns, res);
    } else if (res.status === 404) {
      r.unsupported = true;
    } else if (res.status >= 500) {
      requeue(r, ns, patch);
    }
    // 4xx (412 twice, 413, 400): Hive refused it; the next read reconciles.
  } finally {
    r.inflight.set(ns, (r.inflight.get(ns) ?? 1) - 1);
  }
}

function enqueue(r: Remote, ns: string, task: () => Promise<void>): Promise<void> {
  const next = (r.chains.get(ns) ?? Promise.resolve()).then(task, task).catch(() => {});
  r.chains.set(ns, next);
  return next;
}

/** Sends the pending patch of `ns` now. */
function flush(r: Remote, ns: string, detached = false): Promise<void> {
  const pending = r.pending.get(ns);
  if (!pending) return r.chains.get(ns) ?? Promise.resolve();
  if (pending.timer) clearTimeout(pending.timer);
  r.pending.delete(ns);
  const done = enqueue(r, ns, () => writeThrough(r, ns, pending.patch, detached));
  void done.then(() => {
    for (const resolve of pending.waiters) resolve();
  });
  return done;
}

/** Sends queued resets and edits; resolves when they settled. */
function flushAll(r: Remote): Promise<void> {
  if (!hiveReady(r)) return Promise.resolve();
  const sends = [
    ...[...r.resets].map((ns) => sendReset(r, ns)),
    ...[...r.pending.keys()].map((ns) => flush(r, ns)),
  ];
  return Promise.all(sends).then(() => {});
}

/** Queues `DELETE` of `ns`; kept for the next flush while Hive is unreachable. */
function sendReset(r: Remote, ns: string): Promise<void> {
  r.resets.add(ns);
  return enqueue(r, ns, async () => {
    if (!r.resets.has(ns)) return;
    if (!hiveReady(r)) return;
    r.inflight.set(ns, (r.inflight.get(ns) ?? 0) + 1);
    try {
      const res = await safeFetch(prefsUrl(r.fort, ns), { method: 'DELETE' });
      if (r !== remote || !res) return;
      if (res.ok || res.status === 404) {
        r.resets.delete(ns);
        r.revisions.set(ns, 0);
      } else if (res.status < 500) {
        r.resets.delete(ns);
      }
    } finally {
      r.inflight.set(ns, (r.inflight.get(ns) ?? 1) - 1);
    }
  });
}

/** Drops the remote state: timers, revisions, ETags. Waiters resolve. */
function dropRemote(r: Remote): void {
  for (const pending of r.pending.values()) {
    if (pending.timer) clearTimeout(pending.timer);
    for (const resolve of pending.waiters) resolve();
  }
  r.pending.clear();
  r.resets.clear();
  r.revisions.clear();
  r.listEtag = null;
}

// --- Bridge ---------------------------------------------------------------------

function validNamespace(ns: unknown): ns is string {
  return typeof ns === 'string' && PREFERENCES_NAMESPACE_RE.test(ns);
}

export function getPreference<T = Record<string, unknown>>(namespace: string): T {
  if (!validNamespace(namespace)) return {} as T;
  return clone(readCache(currentFort(), namespace)) as T;
}

export function patchPreference(
  namespace: string,
  partial: Record<string, unknown>,
  options?: { immediate?: boolean },
): Promise<void> {
  if (!validNamespace(namespace)) {
    return Promise.reject(new TypeError(`Invalid preferences namespace: ${String(namespace)}`));
  }
  if (!isPlainObject(partial)) {
    return Promise.reject(new TypeError('A preferences patch must be a JSON object'));
  }
  let patch: Json;
  try {
    patch = clone(partial);
  } catch {
    return Promise.reject(new TypeError('A preferences patch must be JSON'));
  }
  const fort = currentFort();
  const next = applyMergePatch(readCache(fort, namespace), patch) as Json;
  if (jsonBytes(next) > PREFERENCES_MAX_BYTES) {
    return Promise.reject(new RangeError('Preferences namespace would exceed 16 KiB'));
  }
  syncFort();
  setValue(fort, namespace, next);

  const r = remote;
  if (!sources || r.unsupported || r.fort !== fort) return Promise.resolve();

  let pending = r.pending.get(namespace);
  if (pending && patchesConflict(pending.patch, patch)) {
    void flush(r, namespace);
    pending = undefined;
  }
  if (pending) {
    pending.patch = composePatches(pending.patch, patch);
  } else {
    pending = { patch, timer: null, waiters: [] };
    r.pending.set(namespace, pending);
  }
  const done = new Promise<void>((resolve) => pending!.waiters.push(resolve));
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = null;
  if (options?.immediate) {
    void flush(r, namespace);
  } else {
    pending.timer = setTimeout(() => void flush(r, namespace), PREFERENCES_DEBOUNCE_MS);
  }
  return done;
}

export function resetPreference(namespace: string): Promise<void> {
  if (!validNamespace(namespace)) {
    return Promise.reject(new TypeError(`Invalid preferences namespace: ${String(namespace)}`));
  }
  const fort = currentFort();
  syncFort();
  const r = remote;
  const pending = r.pending.get(namespace);
  if (pending) {
    if (pending.timer) clearTimeout(pending.timer);
    r.pending.delete(namespace);
    for (const resolve of pending.waiters) resolve();
  }
  setValue(fort, namespace, {});
  if (!sources || r.unsupported || r.fort !== fort) return Promise.resolve();
  return sendReset(r, namespace);
}

export function subscribePreference(
  namespace: string,
  cb: (value: Record<string, unknown>) => void,
): () => void {
  if (!validNamespace(namespace) || typeof cb !== 'function') return () => {};
  let set = listeners.get(namespace);
  if (!set) {
    set = new Set();
    listeners.set(namespace, set);
  }
  set.add(cb);
  return () => {
    const current = listeners.get(namespace);
    current?.delete(cb);
    if (current?.size === 0) listeners.delete(namespace);
  };
}

/**
 * Follows the active fort and session: re-keys on a fort switch (subscribers
 * get the new fort's values), forgets the remote state on sign-out, and
 * hydrates from Hive once it is reachable.
 */
function syncFort(): void {
  if (!sources) return;
  const fort = currentFort();
  let authenticated = false;
  try {
    authenticated = sources.authenticated();
  } catch {
    authenticated = false;
  }
  if (fort !== remote.fort) {
    const prev = remote;
    // Send the old fort's edits before switching; they are addressed to it.
    for (const ns of [...prev.pending.keys()]) void flush(prev, ns, true);
    remote = newRemote(fort);
    for (const ns of listeners.keys()) {
      const before = prev.fort ? readCache(prev.fort, ns) : {};
      const after = readCache(fort, ns);
      if (!sameJson(before, after)) notify(ns, after);
    }
  } else if (!authenticated && (remote.hydrated || remote.revisions.size > 0 || remote.listEtag)) {
    dropRemote(remote);
    remote = newRemote(fort);
  }
  void hydrate(remote);
}

/** Sign-out: forgets remote revisions, ETags and timers (the cache stays). */
export function clearPreferencesSession(): void {
  dropRemote(remote);
  remote = newRemote(remote.fort);
}

let unsubscribeSources: (() => void) | null = null;

/** Wires the bridge to the shell stores (`stores/services.ts`). */
export function registerPreferenceSources(next: PreferenceSources | null): void {
  unsubscribeSources?.();
  unsubscribeSources = null;
  sources = next;
  if (!next) return;
  unsubscribeSources = next.subscribe?.(syncFort) ?? null;
  syncFort();
}

let installed = false;

function onVisibility(): void {
  if (document.visibilityState === 'visible') void revalidatePreferences();
}

function onFocus(): void {
  void revalidatePreferences();
}

/** Publishes `window.__WORKFORT_PREFERENCES__`. Call once at startup, before remotes mount. */
export function installPreferencesBridge(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const bridge: WorkFortPreferencesBridge = Object.freeze({
    get: getPreference,
    patch: patchPreference,
    reset: resetPreference,
    subscribe: subscribePreference,
  });
  window.__WORKFORT_PREFERENCES__ = bridge;
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
}

/** Test hook: forgets all state. */
export function resetPreferencesForTests(): void {
  registerPreferenceSources(null);
  dropRemote(remote);
  remote = newRemote('');
  memory.clear();
  listeners.clear();
}
