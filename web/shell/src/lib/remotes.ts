import { init, registerRemotes, loadRemote } from '@module-federation/runtime';
import { timeZoneReady } from './time-zone';
import type { ServiceInfo } from './api';
import { uiRefusal } from './page-trust';
import { createSyncSignal } from './sync-signal';

// Bootstrap the MF runtime once. Solid is deliberately not shared with remotes
// (#workfort#1086): each remote bundles its own Solid runtime and mounts into a
// host-provided element, so no reactive state crosses the boundary.
init({ name: 'shell', remotes: [] });

const registeredEntries = new Map<string, string>();
const loadedNames = new Set<string>();
/** Resolved modules, for `loadedServiceModule`. */
const loadedModules = new Map<string, ServiceModule>();
/** Services of the current list whose UI must not run in this page. */
let refusedNames: ReadonlySet<string> = new Set();

/** What a remote was registered with: the service's advertised build. */
export interface RemoteInfo {
  entry: string;
  version?: string;
  ui_hash?: string;
}

/** `ui_hash`, else `version`: the stamp in a remoteEntry URL's `?v=`. */
export function remoteStamp(info: { version?: string; ui_hash?: string }): string | undefined {
  return info.ui_hash?.trim() || info.version?.trim() || undefined;
}

const registeredInfo = new Map<string, RemoteInfo>();
const [loadedInfo, setLoadedInfo] = createSyncSignal<ReadonlyMap<string, RemoteInfo>>(new Map());

/**
 * The build of `serviceName`'s UI loaded in this session (reactive), or
 * `undefined` before it loads. Compare `remoteStamp()` of it with the service's
 * advertised one to spot a pending update.
 */
export function loadedRemoteInfo(serviceName: string): RemoteInfo | undefined {
  return loadedInfo().get(serviceName);
}

/** Forget loaded remote builds and modules (tests). */
export function resetLoadedRemoteInfo(): void {
  loadedModules.clear();
  setLoadedInfo(new Map());
}

export function isRemoteLoaded(serviceName: string): boolean {
  return loadedNames.has(serviceName);
}

/** Exact remoteEntry URLs (including `?v=`) of every registered UI service. */
export function registeredRemoteEntries(): string[] {
  return [...registeredEntries.values()];
}

function buildRemoteEntryUrl(fort: string, svc: ServiceInfo): string {
  const stamp = remoteStamp(svc);
  const base = `/forts/${fort}/api/${svc.name}/ui/remoteEntry.js`;
  return stamp ? `${base}?v=${encodeURIComponent(stamp)}` : base;
}

/**
 * Registers the UIs that may run in this page (see `uiRefusal`); the others are
 * never registered, so their code is never fetched. `localFort`: the fort is a
 * local one, whose configured services need no Pylon.
 */
export function registerNewRemotes(fort: string, services: ServiceInfo[], localFort = false): void {
  type Pending = { name: string; entry: string; type: 'module'; info: RemoteInfo };
  const freshRemotes: Pending[] = [];
  const updatedRemotes: Pending[] = [];

  const trusted = services.filter((s) => uiRefusal(s, localFort) === null);
  const trustedNames = new Set(trusted.map((s) => s.name));
  refusedNames = new Set(services.map((s) => s.name).filter((name) => !trustedNames.has(name)));

  for (const s of trusted) {
    if (!s.enabled || !s.ui) continue;
    const entry = buildRemoteEntryUrl(fort, s);
    const info: RemoteInfo = { entry, version: s.version?.trim() || undefined, ui_hash: s.ui_hash?.trim() || undefined };
    const prev = registeredEntries.get(s.name);
    if (prev === undefined) {
      freshRemotes.push({ name: s.name, entry, type: 'module', info });
    } else if (prev !== entry && !loadedNames.has(s.name)) {
      updatedRemotes.push({ name: s.name, entry, type: 'module', info });
    }
  }

  const remember = (r: Pending) => {
    registeredEntries.set(r.name, r.entry);
    registeredInfo.set(r.name, r.info);
  };
  const toRemote = ({ name, entry, type }: Pending) => ({ name, entry, type });
  if (freshRemotes.length > 0) {
    registerRemotes(freshRemotes.map(toRemote));
    freshRemotes.forEach(remember);
  }
  if (updatedRemotes.length > 0) {
    registerRemotes(updatedRemotes.map(toRemote), { force: true });
    updatedRemotes.forEach(remember);
  }
}

export interface ServiceManifest {
  name: string;
  label: string;
  route: string;
  display: 'nav' | 'menu';
}

export interface ServiceModule {
  mount(el: HTMLElement, props: { fort?: string; apiBase?: string; connected: boolean; route?: string }): void;
  unmount(el: HTMLElement): void;
  manifest: ServiceManifest;
  mountSidebar?(el: HTMLElement): void;
  unmountSidebar?(el: HTMLElement): void;
}

/**
 * The module of a UI that `loadServiceModule` already loaded, without a
 * promise, so that returning to it doesn't suspend. `undefined` if it hasn't
 * loaded or may not run in this page (any more).
 *
 * Kept across fort switches, as Module Federation keeps the loaded remote too;
 * the refused names are always those of the current service list.
 */
export function loadedServiceModule(serviceName: string): ServiceModule | undefined {
  return refusedNames.has(serviceName) ? undefined : loadedModules.get(serviceName);
}

export async function loadServiceModule(
  serviceName: string,
): Promise<ServiceModule> {
  // Also covers a name registered while a trusted service had it.
  if (refusedNames.has(serviceName)) {
    throw new Error(`The UI of "${serviceName}" may not run in this page`);
  }
  // Remotes read the host time zone at mount; publish it first.
  await timeZoneReady();
  const mod = await loadRemote<ServiceModule>(`${serviceName}/index`);
  if (!mod || !mod.mount || !mod.unmount || !mod.manifest) {
    throw new Error(
      `Remote "${serviceName}" must export mount, unmount, and manifest`,
    );
  }
  loadedNames.add(serviceName);
  loadedModules.set(serviceName, mod);
  // Snapshot the build that loaded once: later loads hit the MF cache.
  const info = registeredInfo.get(serviceName);
  if (info && !loadedInfo().has(serviceName)) {
    setLoadedInfo((prev) => new Map(prev).set(serviceName, info));
  }
  return mod;
}
