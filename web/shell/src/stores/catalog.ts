import {
  CatalogFetchError,
  DEFAULT_CATALOG_URL,
  fetchCatalog,
  getCatalogUrl,
  isHttpUrl,
  setCatalogUrl,
  type ParsedCatalog,
} from '../lib/app-catalog';
import { createSyncSignal } from '../lib/sync-signal';
import { shellStorage } from '../lib/shell-storage';

/** When the catalog that loaded last was updated, so Settings can say so before the App Store opens. */
export const CATALOG_UPDATED_STORAGE_KEY = 'workfort:app-store:catalog-updated';

const [catalogUrl, setUrl] = createSyncSignal(getCatalogUrl());
const [catalog, setCatalog] = createSyncSignal<ParsedCatalog | null>(null);
const [catalogError, setCatalogError] = createSyncSignal('');
const [catalogLoading, setCatalogLoading] = createSyncSignal(false);
const [updated, setUpdated] = createSyncSignal<{ url: string; at: string } | null>(readUpdated());

/** The App Store's catalog. Settings > General changes its source, the App Store shows it. */
export { catalog, catalogError, catalogLoading, catalogUrl };

function readUpdated(): { url: string; at: string } | null {
  try {
    const saved = JSON.parse(shellStorage.getItem(CATALOG_UPDATED_STORAGE_KEY) ?? 'null') as { url?: unknown; at?: unknown } | null;
    if (typeof saved?.url === 'string' && typeof saved.at === 'string' && !Number.isNaN(Date.parse(saved.at))) {
      return { url: saved.url, at: saved.at };
    }
  } catch {
    // Storage unavailable or damaged: the next load tells.
  }
  return null;
}

/** When the current source's catalog was last updated, if it ever loaded here. */
export function catalogUpdatedAt(): Date | null {
  const known = updated();
  return known && known.url === catalogUrl() ? new Date(known.at) : null;
}

let request = 0;

/** Loads the saved source's catalog; a newer load wins over one still running. */
export async function loadCatalog(): Promise<void> {
  const current = ++request;
  const url = getCatalogUrl();
  if (url !== catalogUrl()) {
    setUrl(url);
    setCatalog(null);
  }
  setCatalogLoading(true);
  setCatalogError('');
  try {
    const parsed = await fetchCatalog(url);
    if (current !== request) return;
    const loaded = { url, at: parsed.catalog.updated_at };
    setCatalog(parsed);
    setUpdated(loaded);
    try {
      shellStorage.setItem(CATALOG_UPDATED_STORAGE_KEY, JSON.stringify(loaded));
    } catch {
      // Storage unavailable: known for this session only.
    }
  } catch (e) {
    if (current !== request) return;
    setCatalog(null);
    setCatalogError(e instanceof CatalogFetchError ? e.message : 'Could not load the catalog.');
  } finally {
    if (current === request) setCatalogLoading(false);
  }
}

/** Saves another source (empty: the default) and loads it. Returns why it can't be used, or ''. */
export function changeCatalogUrl(value: string): string {
  const url = value.trim() || DEFAULT_CATALOG_URL;
  if (!isHttpUrl(url)) return 'The catalog URL must start with https:// or http://.';
  setCatalogUrl(url);
  void loadCatalog();
  return '';
}
