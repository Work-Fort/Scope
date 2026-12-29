import { create } from '@bufbuild/protobuf';
import { EntityRefSchema, fromWireJson, ResolveRefsRequestSchema, toWireJson, type EntityRef } from '@workfort/proto';
import { fetchServices, toServiceInfos, type ServiceInfo } from './api';
import { OPEN_ROUTE_EVENT } from './deep-link';
import { fortName, services } from '../stores/services';
import { prefixOf, sanitizeEntityPrefixes } from './service-metadata';
import { stripNulls } from './wire';

/**
 * Host entity bridge exposed to service remotes as `window.__WORKFORT_ENTITIES__`.
 *
 * Remotes render entity pills (`wi_…`, `doc_…`, …) by asking Scope to resolve
 * IDs: Scope maps each prefix to its owning service, checks the service is
 * connected in the fort, and batches `POST /v1/refs` calls through the fort's
 * API proxy. Unknown, disconnected or forbidden IDs are silently left out of
 * the result.
 *
 * Fort-wide services declare their prefixes (`entity_prefixes` in discovery).
 * The owners are read from the fort's current services at every call, so
 * nothing outlives a change of fort or of its services.
 *
 * Installed at startup, before remotes mount, on desktop, Android and the web.
 */
export interface ResolvedEntity {
  id: string;
  kind: string;
  title: string;
  /** Full Scope path, e.g. `/forts/<fort>/flow/work-items/<id>?project_id=…`. */
  route: string;
  status?: string;
  subtitle?: string;
  tone?: string;
}

export interface WorkFortEntityBridge {
  /** Prefixes with one owner in the active fort. Read it when needed: it follows discovery. */
  readonly prefixes: readonly string[];
  /** Batch-resolve IDs in the given/active fort. Omit unknown, disconnected, or 403 IDs silently. */
  resolve(
    ids: string[],
    opts?: { fort?: string; signal?: AbortSignal },
  ): Promise<Record<string, ResolvedEntity>>;
  /** SPA navigation within Scope for unmodified primary clicks. */
  navigate(route: string): void;
}

declare global {
  interface Window {
    __WORKFORT_ENTITIES__?: WorkFortEntityBridge;
  }
}

/** Owners of prefixes on services that don't declare them yet. */
const PREFIX_SERVICES: Readonly<Record<string, string>> = Object.freeze({
  wi_: 'flow',
  doc_: 'hive',
  stp_: 'flow',
  trn_: 'flow',
  ins_: 'flow',
  mi_: 'hive',
});

/** Maximum IDs per `POST /v1/refs` request. */
export const REFS_BATCH_SIZE = 100;

/**
 * Prefix → its owning service, or null when several claim it: nobody is asked
 * then, also when one of them is disconnected. Hosted services can't claim any.
 */
function prefixOwners(list: readonly ServiceInfo[]): Map<string, string | null> {
  const owners = new Map<string, string | null>();
  const claim = (prefix: string, service: string) => {
    const owner = owners.get(prefix);
    owners.set(prefix, owner === undefined || owner === service ? service : null);
  };
  const fortWide = list.filter((s) => !s.project_id);
  for (const [prefix, service] of Object.entries(PREFIX_SERVICES)) {
    if (fortWide.some((s) => s.name === service)) claim(prefix, service);
  }
  for (const s of fortWide) {
    for (const prefix of sanitizeEntityPrefixes(s.entity_prefixes)) claim(prefix, s.name);
  }
  return owners;
}

let advertised: readonly string[] = Object.freeze([]);

/** The active fort's prefixes; the same array while they stay the same. */
function entityPrefixes(): readonly string[] {
  const owners = prefixOwners(services());
  const next = [...new Set([...Object.keys(PREFIX_SERVICES), ...owners.keys()])].filter((p) => owners.get(p) !== null);
  if (next.join() !== advertised.join()) advertised = Object.freeze(next);
  return advertised;
}

/** The fort named by the shell store, else by a `/forts/<fort>` pathname. */
export function activeFort(): string {
  const current = fortName();
  if (current) return current;
  if (typeof window === 'undefined') return '';
  const match = window.location.pathname.match(/^\/forts\/([^/]+)/);
  if (!match?.[1]) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** Services of the given fort: the store's for the active fort, else fetched (empty on error). */
export async function fortServices(fort: string): Promise<ServiceInfo[]> {
  if (fort === fortName()) return services();
  try {
    return toServiceInfos((await fetchServices(fort)).services);
  } catch {
    return [];
  }
}

/** True for a same-origin relative path (`/x`), not `//host` or `/\host`. */
function isRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.startsWith('/\\')
  );
}

/** Turns a service-relative `url` into a full Scope route, or null when unsafe. */
export function entityRoute(url: unknown, fort: string): string | null {
  if (!isRelativePath(url)) return null;
  const encoded = encodeURIComponent(fort);
  if (url.startsWith(`/forts/${fort}/`) || url.startsWith(`/forts/${encoded}/`)) return url;
  return `/forts/${encoded}${url}`;
}

export function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** Decodes one `workfort.common.v1.EntityRef`, or null when it is missing or malformed. */
function decodeEntityRef(raw: unknown): EntityRef | null {
  if (!raw || typeof raw !== 'object') return null;
  try {
    return fromWireJson(EntityRefSchema, stripNulls(raw));
  } catch {
    return null;
  }
}

async function fetchRefs(
  fort: string,
  service: string,
  ids: string[],
  signal: AbortSignal | undefined,
): Promise<Record<string, ResolvedEntity>> {
  const out: Record<string, ResolvedEntity> = {};
  let body: unknown;
  try {
    const res = await window.fetch(
      `/forts/${encodeURIComponent(fort)}/api/${encodeURIComponent(service)}/v1/refs`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toWireJson(ResolveRefsRequestSchema, create(ResolveRefsRequestSchema, { ids }))),
        signal,
      },
    );
    if (!res.ok) return out;
    body = await res.json();
  } catch {
    if (signal?.aborted) throw abortError(signal);
    return out;
  }
  // `ResolveRefsResponse.refs`, decoded per entry so a malformed one doesn't drop the rest.
  const refs = (body as { refs?: unknown } | null)?.refs;
  if (!refs || typeof refs !== 'object') return out;
  for (const id of ids) {
    const ref = decodeEntityRef((refs as Record<string, unknown>)[id]);
    // The contract treats an empty field and a missing one the same.
    if (!ref?.kind || !ref.title) continue;
    const route = entityRoute(ref.url, fort);
    if (!route) continue;
    const entity: ResolvedEntity = { id, kind: ref.kind, title: ref.title, route };
    if (ref.status) entity.status = ref.status;
    if (ref.subtitle) entity.subtitle = ref.subtitle;
    if (ref.tone) entity.tone = ref.tone;
    out[id] = entity;
  }
  return out;
}

/** Resolves entity IDs through their owning services' `POST /v1/refs`. */
export async function resolveEntities(
  ids: string[],
  opts?: { fort?: string; signal?: AbortSignal },
): Promise<Record<string, ResolvedEntity>> {
  const signal = opts?.signal;
  if (signal?.aborted) throw abortError(signal);

  const wanted = [...new Set(Array.isArray(ids) ? ids : [])].filter((id) => prefixOf(id));
  if (wanted.length === 0) return {};

  const fort = (typeof opts?.fort === 'string' ? opts.fort.trim() : '') || activeFort();
  if (!fort) return {};

  const active = fort === fortName();
  const list = await fortServices(fort);
  if (signal?.aborted) throw abortError(signal);

  const owners = prefixOwners(list);
  const byService = new Map<string, string[]>();
  for (const id of wanted) {
    const owner = owners.get(prefixOf(id)!);
    if (!owner) continue;
    const owned = byService.get(owner);
    if (owned) owned.push(id);
    else byService.set(owner, [id]);
  }

  const requests: Promise<Record<string, ResolvedEntity>>[] = [];
  for (const [name, serviceIds] of byService) {
    const svc = list.find((s) => s.name === name && !s.project_id);
    if (!svc || svc.enabled === false || svc.connected !== true) continue;
    for (let i = 0; i < serviceIds.length; i += REFS_BATCH_SIZE) {
      requests.push(fetchRefs(fort, name, serviceIds.slice(i, i + REFS_BATCH_SIZE), signal));
    }
  }
  const found: Record<string, ResolvedEntity> = Object.assign({}, ...(await Promise.all(requests)));
  if (!active) return found;
  // The fort or a prefix's owner may have changed while the services answered.
  if (fortName() !== fort) return {};
  const now = prefixOwners(services());
  return Object.fromEntries(Object.entries(found).filter(([id]) => now.get(prefixOf(id)!) === owners.get(prefixOf(id)!)));
}

/** Opens a Scope route through the shell's deep-link handling. */
export function navigateEntity(route: string): void {
  if (!isRelativePath(route)) return;
  window.dispatchEvent(new CustomEvent(OPEN_ROUTE_EVENT, { detail: route }));
}

let installed = false;

/** Publishes `window.__WORKFORT_ENTITIES__`. Call once at startup, before remotes mount. */
export function installEntityBridge(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const bridge: WorkFortEntityBridge = Object.freeze({
    get prefixes() {
      return entityPrefixes();
    },
    resolve: resolveEntities,
    navigate: navigateEntity,
  });
  window.__WORKFORT_ENTITIES__ = bridge;
}
