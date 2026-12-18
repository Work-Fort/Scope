import type { ServiceInfo } from './api';
import {
  abortError,
  activeFort,
  entityRoute,
  fortServices,
  navigateEntity,
  resolveEntities,
} from './entities';
import { subscribeServices } from '../stores/services';
import {
  compatibilityIssueText,
  compatibilityIssues,
  fetchCatalog,
  getCatalogUrl,
  type ParsedCatalog,
} from './app-catalog';
import { SCOPE_VERSION, SHELL_LIBRARIES } from './version';

/**
 * Host slash-command bridge exposed to service remotes as `window.__WORKFORT_COMMANDS__`.
 *
 * Remotes with a composer (Sharkfin) list, complete and run WorkFort slash
 * commands through Scope. Scope owns the registry and gates each command on
 * its owning service being connected in the fort; results are typed so the
 * caller renders them (quota card, markdown, navigation).
 *
 * Installed at startup, before remotes mount, on desktop, Android and the web.
 */
export interface SlashCommandDescriptor {
  name: string;
  description: string;
  usage?: string;
  service: string;
  aliases?: string[];
  argPlaceholder?: string;
  hasCompletions?: boolean;
}

export interface SlashCommandCompletion {
  id: string;
  label: string;
  subtitle?: string;
  badge?: string;
  tone?: string;
}

export interface SlashCommandContext {
  fort?: string;
  channel?: string;
  signal?: AbortSignal;
}

export type SlashCommandErrorCode = 'unavailable' | 'forbidden' | 'invalid' | 'not_found' | 'failed';

export type SlashCommandResult =
  | {
      ok: true;
      kind: 'quotas';
      title: string;
      route?: string;
      fetchedAt: string;
      data: unknown;
      markdown?: string;
    }
  | ArmoryResult
  | { ok: true; kind: 'markdown'; title?: string; body: string }
  | { ok: true; kind: 'navigate'; route: string }
  | { ok: false; code: SlashCommandErrorCode; message: string };

/** One Armory (App Store) catalog app as `/armory` reports it. */
export interface ArmoryApp {
  id: string;
  name: string;
  label: string;
  version: string;
  tagline: string;
  category: string;
  author: string;
  license: string;
  iconUrl?: string;
  status: 'installed' | 'available';
  compatible: boolean;
  /** Why the app cannot run on this Scope build; only when `compatible` is false. */
  incompatibleReason?: string;
  /** Full Scope route of the installed app's UI; only for installed apps with a UI. */
  openRoute?: string;
  /** App Store route that opens the app's install dialog. */
  installRoute: string;
}

export interface ArmoryResult {
  ok: true;
  kind: 'armory';
  query: string;
  categories: string[];
  storeRoute: string;
  apps: ArmoryApp[];
  markdown: string;
}

export interface WorkFortCommandBridge {
  /** Commands available in the given/active fort. */
  list(opts?: { fort?: string }): Promise<SlashCommandDescriptor[]>;
  /** Fires when the available commands may have changed. Returns an unsubscribe function. */
  subscribe(cb: () => void): () => void;
  /** Argument completions for a command (empty when it has none or is unavailable). */
  complete(name: string, query: string, ctx?: SlashCommandContext): Promise<SlashCommandCompletion[]>;
  /** Runs a command. Rejects only with an AbortError when `ctx.signal` aborts. */
  execute(name: string, args: string, ctx?: SlashCommandContext): Promise<SlashCommandResult>;
}

declare global {
  interface Window {
    __WORKFORT_COMMANDS__?: WorkFortCommandBridge;
  }
}

type Failure = Extract<SlashCommandResult, { ok: false }>;

interface CommandDef {
  descriptor: SlashCommandDescriptor;
  /** Whether the command is listed for the fort's services. */
  available(list: ServiceInfo[]): boolean;
  complete?(query: string, fort: string, signal: AbortSignal | undefined): Promise<SlashCommandCompletion[]>;
  execute(args: string, fort: string, list: ServiceInfo[], signal: AbortSignal | undefined): Promise<SlashCommandResult>;
}

const fail = (code: SlashCommandErrorCode, message: string): Failure => ({ ok: false, code, message });

function connected(list: ServiceInfo[], name: string): ServiceInfo | undefined {
  return list.find((s) => s.name === name && s.enabled !== false && s.connected === true);
}

function resolveFort(fort: unknown): string {
  return (typeof fort === 'string' ? fort.trim() : '') || activeFort();
}

function apiBase(fort: string, service: string): string {
  return `/forts/${encodeURIComponent(fort)}/api/${encodeURIComponent(service)}/v1`;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

function httpFailure(status: number, label: string): Failure {
  if (status === 401 || status === 403) return fail('forbidden', `You do not have access to ${label}.`);
  if (status === 502 || status === 503 || status === 504) return fail('unavailable', `${label} is unavailable right now.`);
  return fail('failed', `${label} request failed (HTTP ${status}).`);
}

/** GETs JSON; returns the body or a typed failure. Rethrows only aborts. */
async function getJson(
  url: string,
  label: string,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; body: unknown } | Failure> {
  let res: Response;
  try {
    res = await window.fetch(url, { signal });
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    return fail('failed', `${label} request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) return httpFailure(res.status, label);
  try {
    return { ok: true, body: await res.json() };
  } catch {
    if (signal?.aborted) throw abortError(signal);
    return fail('failed', `${label} returned an invalid response.`);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** A valid timestamp as ISO 8601 UTC (`…Z`), else undefined. */
function isoUtc(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

// --- /quotas -------------------------------------------------------------

function formatPercent(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return `${Math.round(value * 10) / 10}%`;
}

/** Plain markdown summary of an Allot `/v1/pools` response, readable in CLI/MCP. */
export function quotasMarkdown(data: unknown): string {
  const pools = isObject(data) && Array.isArray(data.pools) ? data.pools : [];
  const lines = ['**Subscription quotas**'];
  if (pools.length === 0) {
    lines.push('', 'No subscription pools are configured.');
    return lines.join('\n');
  }
  for (const pool of pools) {
    if (!isObject(pool)) continue;
    const provider = str(pool.provider) ?? str(pool.label) ?? str(pool.name) ?? str(pool.id) ?? 'pool';
    const account = str(pool.account) ?? str(pool.accountLabel);
    let head = `- **${provider}**${account && account !== provider ? ` (${account})` : ''}`;
    if (pool.stale === true) head += ' — _stale data_';
    lines.push(head);
    const windows = Array.isArray(pool.windows) ? pool.windows : [];
    if (windows.length === 0) {
      lines.push('  - no quota windows reported');
      continue;
    }
    for (const win of windows) {
      if (!isObject(win)) continue;
      const label = str(win.shortLabel) ?? str(win.label) ?? 'window';
      const parts = [formatPercent(win.percent) ?? '—'];
      parts.push(win.active === false ? 'idle' : (str(win.paceStatus) ?? 'unknown pace'));
      const resets = isoUtc(win.resetsAt);
      if (resets) parts.push(`resets ${resets}`);
      lines.push(`  - ${label}: ${parts.join(' · ')}`);
    }
  }
  return lines.join('\n');
}

const quotas: CommandDef = {
  descriptor: {
    name: 'quotas',
    description: 'Show subscription pool quotas and pacing',
    usage: '/quotas [--share]',
    service: 'allot',
  },
  // Allot has no UI in GA, so only connectivity gates the command.
  available: (list) => !!connected(list, 'allot'),
  async execute(_args, fort, list, signal) {
    const res = await getJson(`${apiBase(fort, 'allot')}/pools`, 'Allot', signal);
    if (!res.ok) return res;
    const data = res.body;
    const result: SlashCommandResult = {
      ok: true,
      kind: 'quotas',
      title: 'Subscription quotas',
      fetchedAt: (isObject(data) ? isoUtc(data.at) : undefined) ?? new Date().toISOString(),
      data,
      markdown: quotasMarkdown(data),
    };
    const svc = connected(list, 'allot');
    if (svc?.ui === true) {
      const route = entityRoute(svc.route || '/allot', fort);
      if (route) result.route = route;
    }
    return result;
  },
};

// --- /workitem -------------------------------------------------------------

const WORK_ITEM_ID = /^wi_[A-Za-z0-9_-]+$/;
const ROUTE_CACHE_LIMIT = 200;
const routeCache = new Map<string, string>();

function cacheRoute(key: string, route: string): void {
  routeCache.delete(key);
  routeCache.set(key, route);
  while (routeCache.size > ROUTE_CACHE_LIMIT) {
    const oldest = routeCache.keys().next().value;
    if (oldest === undefined) break;
    routeCache.delete(oldest);
  }
}

function itemsOf(body: unknown): Record<string, unknown>[] {
  const raw = Array.isArray(body) ? body : isObject(body) && Array.isArray(body.items) ? body.items : [];
  return raw.filter((item): item is Record<string, unknown> => isObject(item) && !!str(item.id));
}

function itemRoute(item: Record<string, unknown>, fort: string): string | null {
  return entityRoute(str(item.url) ?? `/flow/work-items/${encodeURIComponent(String(item.id))}`, fort);
}

function itemsUrl(fort: string, query: string, limit: number): string {
  return `${apiBase(fort, 'flow')}/items?q=${encodeURIComponent(query)}&limit=${limit}`;
}

function go(route: string): SlashCommandResult {
  navigateEntity(route);
  return { ok: true, kind: 'navigate', route };
}

const workitem: CommandDef = {
  descriptor: {
    name: 'workitem',
    aliases: ['wi'],
    description: 'Jump to a Flow work item',
    usage: '/workitem <id or query>',
    argPlaceholder: 'wi_… or title',
    hasCompletions: true,
    service: 'flow',
  },
  available: (list) => connected(list, 'flow')?.ui === true,
  async complete(query, fort, signal) {
    const res = await getJson(itemsUrl(fort, query.trim(), 15), 'Flow', signal);
    if (!res.ok) return [];
    const out: SlashCommandCompletion[] = [];
    for (const item of itemsOf(res.body)) {
      const id = String(item.id);
      const instance = str(item.instance_name);
      const completion: SlashCommandCompletion = {
        id,
        label: str(item.title) ?? id,
        subtitle: instance ? `${id} · ${instance}` : id,
      };
      const badge = str(item.status);
      if (badge) completion.badge = badge;
      const tone = str(item.tone);
      if (tone) completion.tone = tone;
      out.push(completion);
      const route = itemRoute(item, fort);
      if (route) cacheRoute(`workitem:${fort}:${id}`, route);
    }
    return out;
  },
  async execute(args, fort, _list, signal) {
    const query = args.trim();
    if (!query) return fail('invalid', 'Usage: /workitem <id or query>');

    const cached = routeCache.get(`workitem:${fort}:${query}`);
    if (cached) return go(cached);

    if (WORK_ITEM_ID.test(query)) {
      const found = (await resolveEntities([query], { fort, signal }))[query];
      throwIfAborted(signal);
      if (!found) return fail('not_found', `Work item ${query} was not found.`);
      return go(found.route);
    }

    const res = await getJson(itemsUrl(fort, query, 1), 'Flow', signal);
    if (!res.ok) return res;
    const [item] = itemsOf(res.body);
    const route = item ? itemRoute(item, fort) : null;
    if (!route) return fail('not_found', `No work item matches "${query}".`);
    return go(route);
  },
};

// --- Constellation portals ----------------------------------------------

type Item = Record<string, unknown>;

/** Object entries of `body`: the array itself, or the first array under one of `keys`. */
function listOf(body: unknown, ...keys: string[]): Item[] {
  let raw: unknown[] = [];
  if (Array.isArray(body)) raw = body;
  else if (isObject(body)) {
    for (const key of keys) {
      if (Array.isArray(body[key])) {
        raw = body[key] as unknown[];
        break;
      }
    }
  }
  return raw.filter(isObject);
}

/** `body` itself, or the object under one of `keys` (single-entity GETs). */
function entityOf(body: unknown, ...keys: string[]): Item | undefined {
  if (!isObject(body)) return undefined;
  for (const key of keys) if (isObject(body[key])) return body[key] as Item;
  return body;
}

/** Searchable text of a field: strings, numbers, arrays and `{k: v}` maps (labels, tags). */
function fieldText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return value.map(fieldText).join(' ');
  if (isObject(value)) return Object.entries(value).map(([k, v]) => `${k}=${fieldText(v)}`).join(' ');
  return '';
}

const PORTAL_LIMIT = 15;

/** A service portal: completes entities of a service and navigates to them. */
interface PortalSpec {
  descriptor: SlashCommandDescriptor;
  /** Lists candidates; `query` is passed for server-side search. */
  fetchItems(fort: string, query: string, limit: number, signal: AbortSignal | undefined): Promise<{ ok: true; items: Item[] } | Failure>;
  /** Fields matched client-side; omit when the server already searched. */
  fields?(item: Item): unknown[];
  /** Stable key of an item (what completions return as `id`). */
  key(item: Item): string | undefined;
  completion(item: Item, key: string): SlashCommandCompletion;
  /** Service-relative route, or a full route, of an item. */
  route(item: Item, key: string): string;
  /** Direct lookup for an exact reference; returns a full route or null to fall back to search. */
  direct?(query: string, fort: string, signal: AbortSignal | undefined): Promise<string | null>;
}

const cacheKey = (cmd: string, fort: string, id: string) => `${cmd}:${fort}:${id}`;

function matching(spec: PortalSpec, items: Item[], query: string): { item: Item; key: string }[] {
  const q = query.toLowerCase();
  const out: { item: Item; key: string }[] = [];
  for (const item of items) {
    const key = spec.key(item);
    if (!key) continue;
    if (q && spec.fields && !spec.fields(item).some((f) => fieldText(f).toLowerCase().includes(q))) continue;
    out.push({ item, key });
  }
  return out;
}

function withOptional(c: SlashCommandCompletion, extra: { subtitle?: unknown; badge?: unknown; tone?: unknown }): SlashCommandCompletion {
  const subtitle = str(extra.subtitle);
  if (subtitle) c.subtitle = subtitle;
  const badge = str(extra.badge);
  if (badge) c.badge = badge;
  const tone = str(extra.tone);
  if (tone) c.tone = tone;
  return c;
}

function portal(spec: PortalSpec): CommandDef {
  const name = spec.descriptor.name;
  const noun = spec.descriptor.description.replace(/^Jump to an? /, '');
  return {
    descriptor: spec.descriptor,
    available: (list) => connected(list, spec.descriptor.service)?.ui === true,
    async complete(query, fort, signal) {
      const q = query.trim();
      const res = await spec.fetchItems(fort, q, PORTAL_LIMIT, signal);
      if (!res.ok) return [];
      const out: SlashCommandCompletion[] = [];
      for (const { item, key } of matching(spec, res.items, q).slice(0, PORTAL_LIMIT)) {
        out.push(spec.completion(item, key));
        const route = entityRoute(spec.route(item, key), fort);
        if (route) cacheRoute(cacheKey(name, fort, key), route);
      }
      return out;
    },
    async execute(args, fort, _list, signal) {
      const query = args.trim();
      if (!query) return fail('invalid', `Usage: ${spec.descriptor.usage ?? `/${name}`}`);

      const cached = routeCache.get(cacheKey(name, fort, query));
      if (cached) return go(cached);

      if (spec.direct) {
        const route = await spec.direct(query, fort, signal);
        throwIfAborted(signal);
        if (route) return go(route);
      }

      const res = await spec.fetchItems(fort, query, 1, signal);
      if (!res.ok) return res;
      const found = matching(spec, res.items, query);
      const lower = query.toLowerCase();
      const pick = found.find(({ key }) => key.toLowerCase() === lower) ?? found[0];
      const route = pick ? entityRoute(spec.route(pick.item, pick.key), fort) : null;
      if (!route) return fail('not_found', `No ${noun} matches "${query}".`);
      return go(route);
    },
  };
}

/** GETs a list for a portal. */
async function fetchList(
  url: string,
  label: string,
  signal: AbortSignal | undefined,
  keys: string[],
): Promise<{ ok: true; items: Item[] } | Failure> {
  const res = await getJson(url, label, signal);
  if (!res.ok) return res;
  return { ok: true, items: listOf(res.body, ...keys) };
}

/** GETs one entity; undefined on any failure (the caller falls back to search). */
async function fetchEntity(url: string, label: string, signal: AbortSignal | undefined, keys: string[]): Promise<Item | undefined> {
  const res = await getJson(url, label, signal);
  return res.ok ? entityOf(res.body, ...keys) : undefined;
}

const enc = encodeURIComponent;
/** Encodes a repository path per `/` segment so `org/repo` keeps its slash. */
const encodeRepo = (repo: string) => repo.split('/').map(enc).join('/');
const combineBase = (fort: string) => `/forts/${enc(fort)}/api/combine/api/v1`;
const SINGLE_TOKEN = /^\S+$/;

const milestone = portal({
  descriptor: {
    name: 'milestone',
    aliases: ['ms'],
    description: 'Jump to a Flow milestone',
    usage: '/milestone <id or name>',
    argPlaceholder: 'name or id',
    hasCompletions: true,
    service: 'flow',
  },
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'flow')}/milestones`, 'Flow', signal, ['milestones', 'items']),
  fields: (m) => [m.name, m.id],
  key: (m) => str(m.id),
  completion: (m, id) => withOptional({ id, label: str(m.name) ?? id }, { subtitle: id, badge: m.status ?? m.state, tone: m.tone }),
  route: (m, id) => str(m.url) ?? `/flow/milestones/${enc(id)}`,
});

const DOC_ID = /^doc_[A-Za-z0-9_-]+$/;

const doc = portal({
  descriptor: {
    name: 'doc',
    aliases: ['memory'],
    description: 'Jump to a Hive document',
    usage: '/doc <id or query>',
    argPlaceholder: 'doc_… or title',
    hasCompletions: true,
    service: 'hive',
  },
  fetchItems: (fort, q, limit, signal) =>
    fetchList(`${apiBase(fort, 'hive')}/documents?q=${enc(q)}&limit=${limit}`, 'Hive', signal, ['items', 'documents']),
  key: (d) => str(d.id),
  completion: (d, id) => withOptional({ id, label: str(d.title) ?? id }, { subtitle: d.subtitle, badge: d.status, tone: d.tone }),
  route: (d, id) => str(d.url) ?? `/hive/documents/${enc(id)}`,
  async direct(query, fort, signal) {
    if (!DOC_ID.test(query)) return null;
    return (await resolveEntities([query], { fort, signal }))[query]?.route ?? null;
  },
});

const agent = portal({
  descriptor: {
    name: 'agent',
    description: 'Jump to a Hive agent',
    usage: '/agent <name or id>',
    argPlaceholder: 'name or id',
    hasCompletions: true,
    service: 'hive',
  },
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'hive')}/agents`, 'Hive', signal, ['agents', 'items']),
  fields: (a) => [a.name, a.id, a.role, a.project, a.status],
  key: (a) => str(a.id),
  completion: (a, id) =>
    withOptional(
      { id, label: str(a.name) ?? id },
      { subtitle: [id, str(a.role), str(a.project)].filter(Boolean).join(' · '), badge: a.status },
    ),
  route: (a, id) => `/hive/agents/${enc(id)}`,
});

const repo = portal({
  descriptor: {
    name: 'repo',
    description: 'Jump to a Combine repository',
    usage: '/repo <name>',
    argPlaceholder: 'repository',
    hasCompletions: true,
    service: 'combine',
  },
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${combineBase(fort)}/repos`, 'Combine', signal, ['repos', 'items']),
  fields: (r) => [r.name, r.description, r.project_name],
  key: (r) => str(r.name),
  completion: (r, name) =>
    withOptional({ id: name, label: name }, { subtitle: str(r.description) ?? r.project_name, badge: r.default_branch }),
  route: (_r, name) => `/combine/repos/${encodeRepo(name)}`,
});

const PR_REF = /^(.+)#(\d+)$/;
const prKey = (p: Item): string | undefined => {
  const repoName = str(p.repo);
  const number = typeof p.number === 'number' || (typeof p.number === 'string' && /^\d+$/.test(p.number)) ? String(p.number) : undefined;
  return repoName && number ? `${repoName}#${number}` : undefined;
};
const prRoute = (key: string) => {
  const [, repoName, number] = PR_REF.exec(key) ?? [];
  return `/combine/repos/${encodeRepo(repoName ?? '')}/pulls/${enc(number ?? '')}`;
};

const pr = portal({
  descriptor: {
    name: 'pr',
    description: 'Jump to a Combine pull request',
    usage: '/pr <repo#number or query>',
    argPlaceholder: 'repo#123 or title',
    hasCompletions: true,
    service: 'combine',
  },
  fetchItems: (fort, _q, _limit, signal) =>
    fetchList(`${combineBase(fort)}/pulls?status=open&limit=50`, 'Combine', signal, ['pulls', 'items']),
  fields: (p) => [p.repo, `#${fieldText(p.number)}`, p.title, p.source_branch, p.target_branch, p.author],
  key: prKey,
  completion: (p, key) =>
    withOptional(
      { id: key, label: `#${fieldText(p.number)} ${str(p.title) ?? ''}`.trim() },
      {
        subtitle: `${str(p.repo)} · ${str(p.source_branch) ?? '?'} → ${str(p.target_branch) ?? '?'}`,
        badge: p.status,
      },
    ),
  route: (_p, key) => prRoute(key),
  async direct(query, fort, signal) {
    const m = PR_REF.exec(query);
    if (!m || /\s/.test(m[1])) return null;
    const found = await fetchEntity(`${combineBase(fort)}/repos/${encodeRepo(m[1])}/pulls/${m[2]}`, 'Combine', signal, ['pull']);
    if (!found) return null;
    return entityRoute(prRoute(prKey(found) ?? `${m[1]}#${m[2]}`), fort);
  },
});

const job = portal({
  descriptor: {
    name: 'job',
    description: 'Jump to a Nexus job',
    usage: '/job <id or query>',
    argPlaceholder: 'job id, owner or state',
    hasCompletions: true,
    service: 'nexus',
  },
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'nexus')}/jobs?limit=50`, 'Nexus', signal, ['jobs', 'items']),
  fields: (j) => [j.id, j.owner, j.state, j.kind, j.lane, j.labels],
  key: (j) => str(j.id),
  completion: (j, id) =>
    withOptional(
      { id, label: id },
      { subtitle: [str(j.owner), str(j.kind) ?? str(j.lane) ?? str(j.server)].filter(Boolean).join(' · '), badge: j.state },
    ),
  route: (_j, id) => `/nexus/jobs/${enc(id)}`,
  async direct(query, fort, signal) {
    if (!SINGLE_TOKEN.test(query)) return null;
    const found = await fetchEntity(`${apiBase(fort, 'nexus')}/jobs/${enc(query)}`, 'Nexus', signal, ['job']);
    const id = found && str(found.id);
    return id ? entityRoute(`/nexus/jobs/${enc(id)}`, fort) : null;
  },
});

const vm = portal({
  descriptor: {
    name: 'vm',
    description: 'Jump to a Nexus VM',
    usage: '/vm <name or id>',
    argPlaceholder: 'name, id or node',
    hasCompletions: true,
    service: 'nexus',
  },
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'nexus')}/vms`, 'Nexus', signal, ['vms', 'items']),
  fields: (v) => [v.name, v.id, v.node_id, v.owner, v.tags],
  key: (v) => str(v.id),
  completion: (v, id) =>
    withOptional(
      { id, label: str(v.name) ?? id },
      {
        subtitle: [str(v.node_id), str(v.ip) ?? str(v.runtime), str(v.owner)].filter(Boolean).join(' · '),
        badge: v.draining === true ? 'draining' : v.state,
      },
    ),
  route: (_v, id) => `/nexus/vms/${enc(id)}`,
  async direct(query, fort, signal) {
    if (!SINGLE_TOKEN.test(query)) return null;
    const found = await fetchEntity(`${apiBase(fort, 'nexus')}/vms/${enc(query)}`, 'Nexus', signal, ['vm']);
    const id = found && str(found.id);
    return id ? entityRoute(`/nexus/vms/${enc(id)}`, fort) : null;
  },
});

// --- /armory -------------------------------------------------------------

/** How long a fetched catalog is reused; installed state is always read live. */
export const ARMORY_CATALOG_TTL_MS = 60_000;

let catalogCache: { url: string; at: number; promise: Promise<ParsedCatalog> } | null = null;

function loadArmoryCatalog(): Promise<ParsedCatalog> {
  const url = getCatalogUrl();
  const now = Date.now();
  if (catalogCache && catalogCache.url === url && now - catalogCache.at < ARMORY_CATALOG_TTL_MS) return catalogCache.promise;
  const entry = { url, at: now, promise: fetchCatalog(url) };
  catalogCache = entry;
  // A failed fetch is not cached.
  entry.promise.catch(() => {
    if (catalogCache === entry) catalogCache = null;
  });
  return entry.promise;
}

/** Names Pylon's admin API has registered (operators only; empty otherwise). */
async function adminServiceNames(fort: string, signal: AbortSignal | undefined): Promise<Set<string>> {
  const res = await getJson(`/forts/${enc(fort)}/api/admin/services`, 'Pylon', signal);
  const names = new Set<string>();
  if (!res.ok) return names;
  for (const rec of listOf(res.body, 'services')) {
    const n = str(rec.name);
    if (n) names.add(n);
  }
  return names;
}

function mdEscape(text: string): string {
  return text.replace(/([\\`*_[\]<>|])/g, '\\$1');
}

/** Markdown fallback of an `/armory` result for readers without the card. */
export function armoryMarkdown(result: Pick<ArmoryResult, 'query' | 'apps' | 'storeRoute'>): string {
  const head = result.query ? `**Armory** — apps matching “${mdEscape(result.query)}”` : '**Armory** — WorkFort apps';
  const lines = [head, ''];
  if (result.apps.length === 0) {
    lines.push(result.query ? 'No apps match.' : 'The catalog has no apps yet.');
  }
  for (const app of result.apps) {
    const parts = [`v${mdEscape(app.version)}`, app.status === 'installed' ? 'installed' : 'available'];
    if (!app.compatible) parts.push('upgrade required');
    lines.push(`- **${mdEscape(app.label)}** — ${mdEscape(app.tagline)} (${parts.join(' · ')})`);
  }
  lines.push('', `Open the App Store: ${result.storeRoute}`);
  return lines.join('\n');
}

const armory: CommandDef = {
  descriptor: {
    name: 'armory',
    description: 'Browse the Armory app catalog',
    usage: '/armory [query]',
    argPlaceholder: '[query]',
    service: 'scope',
  },
  available: () => true,
  async execute(args, fort, list, signal) {
    if (!fort) return fail('unavailable', 'Open a fort to browse the Armory.');
    const query = args.trim();
    const [catalog, adminNames] = await Promise.all([
      loadArmoryCatalog().then(
        (c) => ({ ok: true as const, catalog: c }),
        (err: unknown) => fail('unavailable', `The Armory catalog could not be loaded: ${err instanceof Error ? err.message : String(err)}`),
      ),
      adminServiceNames(fort, signal),
    ]);
    throwIfAborted(signal);
    if (!catalog.ok) return catalog;

    const encodedFort = enc(fort);
    const storeBase = `/forts/${encodedFort}/apps`;
    const versions = { scope: SCOPE_VERSION, voidableUi: SHELL_LIBRARIES['@voidable/ui'] };
    const allApps = catalog.catalog.catalog.apps;
    const q = query.toLowerCase();
    const apps: ArmoryApp[] = [];
    for (const app of allApps) {
      if (q && ![app.label, app.name, app.tagline, app.description, app.category, app.author.name].some((s) => s.toLowerCase().includes(q))) {
        continue;
      }
      const svc = list.find((s) => s.name === app.name);
      const installed = !!svc || adminNames.has(app.name);
      const issues = compatibilityIssues(app, versions);
      const out: ArmoryApp = {
        id: app.id,
        name: app.name,
        label: app.label,
        version: app.version,
        tagline: app.tagline,
        category: app.category,
        author: app.author.name,
        license: app.license,
        status: installed ? 'installed' : 'available',
        compatible: issues.length === 0,
        installRoute: `${storeBase}?install=${enc(app.id)}`,
      };
      if (app.icon_url) out.iconUrl = app.icon_url;
      if (issues.length) out.incompatibleReason = issues.map(compatibilityIssueText).join(' ');
      if (installed && svc?.ui === true) {
        const route = entityRoute(svc.route || `/${app.name}`, fort);
        if (route) out.openRoute = route;
      }
      apps.push(out);
    }
    const storeRoute = query ? `${storeBase}?q=${enc(query)}` : storeBase;
    const categories = [...new Set(allApps.map((a) => a.category))].sort();
    return { ok: true, kind: 'armory', query, categories, storeRoute, apps, markdown: armoryMarkdown({ query, apps, storeRoute }) };
  },
};

// --- /help -------------------------------------------------------------

function helpBody(listed: SlashCommandDescriptor[]): string {
  const lines = ['Available slash commands:', ''];
  for (const cmd of listed) {
    const aliases = cmd.aliases?.length ? ` (alias ${cmd.aliases.map((a) => `/${a}`).join(', ')})` : '';
    lines.push(`- \`${cmd.usage ?? `/${cmd.name}`}\`${aliases} — ${cmd.description}`);
  }
  return lines.join('\n');
}

const help: CommandDef = {
  descriptor: {
    name: 'help',
    description: 'List available WorkFort slash commands',
    usage: '/help',
    service: 'scope',
  },
  available: () => true,
  async execute(_args, _fort, list) {
    return { ok: true, kind: 'markdown', title: 'WorkFort commands', body: helpBody(listedFor(list)) };
  },
};

// --- Registry -------------------------------------------------------------

const COMMANDS: readonly CommandDef[] = Object.freeze([
  help,
  quotas,
  workitem,
  milestone,
  doc,
  agent,
  repo,
  pr,
  job,
  vm,
  armory,
]);

function copyDescriptor(d: SlashCommandDescriptor): SlashCommandDescriptor {
  return d.aliases ? { ...d, aliases: [...d.aliases] } : { ...d };
}

function listedFor(list: ServiceInfo[]): SlashCommandDescriptor[] {
  return COMMANDS.filter((c) => c.available(list)).map((c) => copyDescriptor(c.descriptor));
}

function normalizeName(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^\/+/, '').toLowerCase() : '';
}

function findCommand(name: unknown): CommandDef | undefined {
  const key = normalizeName(name);
  if (!key) return undefined;
  return COMMANDS.find((c) => c.descriptor.name === key || c.descriptor.aliases?.includes(key));
}

/** Commands available in the given/active fort. */
export async function listCommands(opts?: { fort?: string }): Promise<SlashCommandDescriptor[]> {
  const fort = resolveFort(opts?.fort);
  const list = fort ? await fortServices(fort) : [];
  return listedFor(list);
}

export async function completeCommand(
  name: string,
  query: string,
  ctx?: SlashCommandContext,
): Promise<SlashCommandCompletion[]> {
  const signal = ctx?.signal;
  throwIfAborted(signal);
  const cmd = findCommand(name);
  if (!cmd?.complete) return [];
  const fort = resolveFort(ctx?.fort);
  if (!fort) return [];
  const list = await fortServices(fort);
  throwIfAborted(signal);
  if (!cmd.available(list)) return [];
  const out = await cmd.complete(typeof query === 'string' ? query : '', fort, signal);
  throwIfAborted(signal);
  return out;
}

export async function executeCommand(
  name: string,
  args: string,
  ctx?: SlashCommandContext,
): Promise<SlashCommandResult> {
  const signal = ctx?.signal;
  throwIfAborted(signal);
  const cmd = findCommand(name);
  if (!cmd) return fail('not_found', `Unknown command /${normalizeName(name)}. Try /help.`);
  const fort = resolveFort(ctx?.fort);
  const list = fort ? await fortServices(fort) : [];
  throwIfAborted(signal);
  if (!cmd.available(list)) {
    return fail('unavailable', `/${cmd.descriptor.name} is unavailable: ${cmd.descriptor.service} is not connected in this fort.`);
  }
  try {
    const result = await cmd.execute(typeof args === 'string' ? args : '', fort, list, signal);
    throwIfAborted(signal);
    return result;
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    return fail('failed', err instanceof Error ? err.message : String(err));
  }
}

export function subscribeCommands(cb: () => void): () => void {
  return subscribeServices(cb);
}

/** Test hook: clears the completion route cache and the Armory catalog cache. */
export function clearCommandCaches(): void {
  routeCache.clear();
  catalogCache = null;
}

let installed = false;

/** Publishes `window.__WORKFORT_COMMANDS__`. Call once at startup, before remotes mount. */
export function installCommandBridge(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const bridge: WorkFortCommandBridge = Object.freeze({
    list: listCommands,
    subscribe: subscribeCommands,
    complete: completeCommand,
    execute: executeCommand,
  });
  window.__WORKFORT_COMMANDS__ = bridge;
}
