import { init, registerRemotes, loadRemote } from '@module-federation/runtime';
import { hourCycleReady } from './hour-cycle';
import { timeZoneReady } from './time-zone';
import { createStore } from 'solid-js/store';
import type { ServiceInfo } from './api';

// Bootstrap MF runtime once and materialize shared solid-js/store eagerly so
// remotes with a newer patch version share the host singleton instead of loading
// a duplicate SolidJS reactive runtime.
init({ name: 'shell', remotes: [] });
void createStore({});

const registeredEntries = new Map<string, string>();
const loadedNames = new Set<string>();

export function isRemoteLoaded(serviceName: string): boolean {
  return loadedNames.has(serviceName);
}

/** Exact remoteEntry URLs (including `?v=`) of every registered UI service. */
export function registeredRemoteEntries(): string[] {
  return [...registeredEntries.values()];
}

function buildRemoteEntryUrl(fort: string, svc: ServiceInfo): string {
  const stamp = svc.ui_hash?.trim() || svc.version?.trim();
  const base = `/forts/${fort}/api/${svc.name}/ui/remoteEntry.js`;
  return stamp ? `${base}?v=${encodeURIComponent(stamp)}` : base;
}

export function registerNewRemotes(fort: string, services: ServiceInfo[]): void {
  const freshRemotes: Array<{ name: string; entry: string; type: 'module' }> = [];
  const updatedRemotes: Array<{ name: string; entry: string; type: 'module' }> = [];

  for (const s of services) {
    if (!s.enabled || !s.ui) continue;
    const entry = buildRemoteEntryUrl(fort, s);
    const prev = registeredEntries.get(s.name);
    if (prev === undefined) {
      freshRemotes.push({ name: s.name, entry, type: 'module' });
    } else if (prev !== entry && !loadedNames.has(s.name)) {
      updatedRemotes.push({ name: s.name, entry, type: 'module' });
    }
  }

  if (freshRemotes.length > 0) {
    registerRemotes(freshRemotes);
    freshRemotes.forEach((r) => registeredEntries.set(r.name, r.entry));
  }
  if (updatedRemotes.length > 0) {
    registerRemotes(updatedRemotes, { force: true });
    updatedRemotes.forEach((r) => registeredEntries.set(r.name, r.entry));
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

export async function loadServiceModule(
  serviceName: string,
): Promise<ServiceModule> {
  // Remotes read the host hour cycle and time zone at mount; publish them first.
  await Promise.all([hourCycleReady(), timeZoneReady()]);
  const mod = await loadRemote<ServiceModule>(`${serviceName}/index`);
  if (!mod || !mod.mount || !mod.unmount || !mod.manifest) {
    throw new Error(
      `Remote "${serviceName}" must export mount, unmount, and manifest`,
    );
  }
  loadedNames.add(serviceName);
  return mod;
}
