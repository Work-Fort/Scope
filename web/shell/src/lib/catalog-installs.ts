// SPDX-License-Identifier: Apache-2.0
/**
 * Which services of a fort were registered from an App Store catalog, kept on
 * this device: Pylon doesn't record where a service came from. Core services
 * and custom apps are never in here, so they can't be taken for delisted apps.
 */
import { shellStorage } from './shell-storage';

const STORAGE_PREFIX = 'workfort:app-store:installs:';

export interface CatalogInstall {
  /** Pylon's ID of the registered service (`svc_...`). */
  service: string;
  /** URL of the catalog that listed the app. */
  catalog: string;
  /** The app's `id` and `name` in that catalog; the operator may register it under another name. */
  id: string;
  name: string;
}

const isInstall = (v: unknown): v is CatalogInstall =>
  typeof v === 'object' &&
  v !== null &&
  (['service', 'catalog', 'id', 'name'] as const).every((k) => typeof (v as Record<string, unknown>)[k] === 'string');

export function catalogInstalls(fort: string): CatalogInstall[] {
  try {
    const list: unknown = JSON.parse(shellStorage.getItem(STORAGE_PREFIX + fort) ?? '[]');
    return Array.isArray(list) ? list.filter(isInstall) : [];
  } catch {
    return [];
  }
}

function save(fort: string, list: CatalogInstall[]): CatalogInstall[] {
  try {
    if (list.length > 0) shellStorage.setItem(STORAGE_PREFIX + fort, JSON.stringify(list));
    else shellStorage.removeItem(STORAGE_PREFIX + fort);
  } catch {
    // Storage unavailable: known for this session only.
  }
  return list;
}

/** Records a registration from a catalog; returns the fort's new list. */
export function recordCatalogInstall(fort: string, install: CatalogInstall): CatalogInstall[] {
  return save(fort, [...catalogInstalls(fort).filter((i) => i.service !== install.service), install]);
}

/** Drops a removed service; returns the fort's new list. */
export function forgetCatalogInstall(fort: string, service: string): CatalogInstall[] {
  return save(fort, catalogInstalls(fort).filter((i) => i.service !== service));
}

/** Drops all that is recorded for a fort. */
export function clearCatalogInstalls(fort: string): void {
  save(fort, []);
}
