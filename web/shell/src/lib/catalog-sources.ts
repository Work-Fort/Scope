// SPDX-License-Identifier: Apache-2.0
/**
 * Where a fort's App Store gets its apps: a list that Pylon keeps for the fort
 * (`workfort.pylon.v1` catalog_source.proto). Every member reads it, only the
 * fort's admins change it. An empty list is a decision, never a reason to use a default.
 */
import { create, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import {
  CatalogSourceSchema,
  CreateCatalogSourceRequestSchema,
  ListCatalogSourcesResponseSchema,
  PatchCatalogSourceRequestSchema,
  toWireJson,
} from '@workfort/proto';
import { AdminApiError } from './admin-services';
import { DEFAULT_CATALOG_URL, fetchCatalog, isHttpUrl, type CatalogApp, type ParsedCatalog } from './app-catalog';
import type { CatalogInstall } from './catalog-installs';
import { decodeWire } from './wire';

export interface CatalogSource {
  id: string;
  name: string;
  url: string;
}

export interface CatalogSources {
  sources: CatalogSource[];
  /** False for a fort whose Pylon has no list yet: it has the default source, which nobody can change. */
  managed: boolean;
}

/** Pylon's ID of the official source that every fort starts with. */
export const OFFICIAL_SOURCE_ID = 'workfort-official';

/** What a fort without a list has. */
export const DEFAULT_SOURCE: CatalogSource = { id: OFFICIAL_SOURCE_ID, name: 'WorkFort', url: DEFAULT_CATALOG_URL };

const TIMEOUT_MS = 15_000;

const api = (fort: string) => `/forts/${encodeURIComponent(fort)}/api`;
const one = (fort: string, id: string) => `${api(fort)}/admin/catalog-sources/${encodeURIComponent(id)}`;

/** Asks the fort; its own reason becomes the error's text. */
async function ask(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    text = await res.text();
  } catch {
    throw new AdminApiError(0, 'Could not reach the fort.');
  }
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    // Not Pylon's answer, for example a proxy's.
  }
  if (!res.ok) {
    throw new AdminApiError(
      res.status,
      typeof json?.error === 'string' && json.error ? json.error : `The fort answered with an error (${res.status}).`,
    );
  }
  return json;
}

function decode<S extends DescMessage>(schema: S, json: unknown): MessageShape<S> {
  if (typeof json !== 'object' || json === null) throw new AdminApiError(0, 'The fort gave an answer that can’t be read.');
  return decodeWire(schema, json);
}

const plain = ({ id, name, url }: CatalogSource): CatalogSource => ({ id, name, url });

/** The fort's sources. Only a 404, from a Pylon without the list, gives the default. */
export async function listCatalogSources(fort: string, signal?: AbortSignal): Promise<CatalogSources> {
  let json: unknown;
  try {
    json = await ask('GET', `${api(fort)}/catalog-sources`, undefined, signal);
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) return { sources: [DEFAULT_SOURCE], managed: false };
    throw e;
  }
  return { sources: decode(ListCatalogSourcesResponseSchema, json).catalogSources.map(plain), managed: true };
}

/**
 * Whether Pylon lets this person change the fort's sources. Pylon has its own
 * grants, which the session's role doesn't tell. Any failure is a no.
 */
export async function canManageCatalogSources(fort: string): Promise<boolean> {
  try {
    decode(ListCatalogSourcesResponseSchema, await ask('GET', `${api(fort)}/admin/catalog-sources`));
    return true;
  } catch {
    return false;
  }
}

export async function addCatalogSource(fort: string, source: Omit<CatalogSource, 'id'>): Promise<CatalogSource> {
  const body = toWireJson(CreateCatalogSourceRequestSchema, create(CreateCatalogSourceRequestSchema, source));
  return plain(decode(CatalogSourceSchema, await ask('POST', `${api(fort)}/admin/catalog-sources`, body)));
}

/** Changes only what `change` has. */
export async function changeCatalogSource(fort: string, id: string, change: Partial<Omit<CatalogSource, 'id'>>): Promise<CatalogSource> {
  const body = toWireJson(PatchCatalogSourceRequestSchema, create(PatchCatalogSourceRequestSchema, change));
  return plain(decode(CatalogSourceSchema, await ask('PATCH', one(fort, id), body)));
}

/** One that is gone already is removed too. */
export async function removeCatalogSource(fort: string, id: string): Promise<void> {
  try {
    await ask('DELETE', one(fort, id));
  } catch (e) {
    if (!(e instanceof AdminApiError && e.status === 404)) throw e;
  }
}

/** Why an address can't be a source's, by Pylon's rules; '' when it can. */
export function sourceUrlProblem(value: string): string {
  const url = value.trim();
  if (!url) return 'Required';
  if (!isHttpUrl(url)) return 'Use an http:// or https:// address';
  const { username, password } = new URL(url);
  return username || password ? 'Use an address without a user name or password' : '';
}

/** Whether a typed address starts with http://, so what it sends isn't encrypted. */
export const isUnencrypted = (value: string) => /^\s*http:\/\//i.test(value);

// --- The apps of the sources ---

/** An app with the source that lists it. The same app in two sources is two of these. */
export interface ListedApp {
  app: CatalogApp;
  source: CatalogSource;
}

/** A source and what its catalog gave: neither `catalog` nor `error` while it loads. */
export interface SourceCatalog {
  source: CatalogSource;
  catalog?: ParsedCatalog;
  apps: ListedApp[];
  error?: string;
}

/** Reads a source's catalog; a failure is part of the answer. */
export async function readSource(source: CatalogSource): Promise<SourceCatalog> {
  try {
    const catalog = await fetchCatalog(source.url);
    return { source, catalog, apps: catalog.catalog.apps.map((app) => ({ app, source })) };
  } catch (e) {
    return { source, apps: [], error: e instanceof Error && e.message ? e.message : 'Could not load the catalog.' };
  }
}

/** Whether an app was installed from `source`. Installs from before the fort had a list came from the default address. */
export const installedFrom = (install: Pick<CatalogInstall, 'catalog'>, source: CatalogSource): boolean =>
  install.catalog === source.url || (source.id === OFFICIAL_SOURCE_ID && install.catalog === DEFAULT_CATALOG_URL);
