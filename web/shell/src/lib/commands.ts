import type { DescMessage } from '@bufbuild/protobuf';
import {
  AgentRecordSchema,
  JobSchema,
  ListPoolsResponseSchema,
  MilestoneSchema,
  PullRequestSchema,
  QuotaPoolSchema,
  QuotaWindowSchema,
  SlashCommandAnswerSchema,
  VmSchema,
  WorkItemRowSchema,
  type SlashCommandAnswer,
  type WorkItemRow,
} from '@workfort/proto';
import type { ServiceInfo } from './api';
import {
  abortError,
  activeFort,
  entityRoute,
  fortServices,
  navigateEntity,
  resolveEntities,
} from './entities';
import { fortName, services, subscribeServices } from '../stores/services';
import {
  COMPLETIONS_MAX_ITEMS,
  COMPLETIONS_QUERY_MAX_BYTES,
  parseCompletions,
  parseSummary,
  type SlashCommandCompletion,
  type SlashCommandSummary,
  type UiPrefix,
} from './command-answers';
import {
  ENDPOINT_MAX_BYTES,
  MANIFEST_MAX_BYTES,
  byteLength,
  isSafeCommandsPath,
  isSafeServicePath,
  joinUnder,
  parseCommandManifest,
  readLimitedJson,
  substituteArg,
  type ManifestCommand,
} from './command-manifests';
import {
  compatibilityIssueText,
  compatibilityIssues,
  fetchCatalog,
  getCatalogUrl,
  type ParsedCatalog,
} from './app-catalog';
import { SCOPE_VERSION, SHELL_LIBRARIES } from './version';
import { decodeEach, decodeWire, listEntries, wireObject } from './wire';

/**
 * Host slash-command bridge exposed to service remotes as `window.__WORKFORT_COMMANDS__`.
 *
 * Remotes with a composer (Sharkfin) list, complete and run WorkFort slash
 * commands through Scope. Scope owns the registry and gates each command on
 * its owning service being connected in the fort; results are typed so the
 * caller renders them (quota card, markdown, navigation).
 *
 * Besides the built-in commands, services can declare their own in a
 * manifest (`commands_path`, see `command-manifests.ts`). Every service
 * command is invocable as `/<service>:<name>`; the bare `/<name>` only when no
 * core command and no other service claims it.
 *
 * Installed at startup, before remotes mount, on desktop, Android and the web.
 */
export interface SlashCommandDescriptor {
  /** What to invoke: a bare name (`quotas`) or `<service>:<name>` when the bare name collides. */
  name: string;
  description: string;
  usage?: string;
  service: string;
  /** Display label of the owning service, when it has one. */
  serviceLabel?: string;
  aliases?: string[];
  argPlaceholder?: string;
  hasCompletions?: boolean;
}

export type { SlashCommandCompletion, SlashCommandSummary };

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
      shareable?: boolean;
    }
  | ArmoryResult
  | {
      ok: true;
      kind: 'markdown';
      title?: string;
      body: string;
      /** The same output as meters, already validated. Renderers without them show `body`. */
      summary?: SlashCommandSummary;
      shareable?: boolean;
    }
  | { ok: true; kind: 'navigate'; route: string; shareable?: boolean }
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
  /** Slash commands the catalog says the app provides (preview). */
  commands?: Array<{ name: string; description: string; usage?: string }>;
}

export interface ArmoryResult {
  ok: true;
  kind: 'armory';
  query: string;
  categories: string[];
  storeRoute: string;
  apps: ArmoryApp[];
  markdown: string;
  shareable?: boolean;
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

/**
 * A time in Unix milliseconds as ISO 8601 UTC. 0 and anything before it is
 * "no time": idle Supply Depot windows report `resetsAt: 0`, which is not 1970.
 */
function isoUtc(value: bigint | undefined): string | undefined {
  if (value === undefined || value <= 0n) return undefined;
  const time = new Date(Number(value));
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

// --- /quotas -------------------------------------------------------------

function formatPercent(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return `${Math.round(value * 10) / 10}%`;
}

/** Plain markdown summary of a Supply Depot `/v1/pools` response, readable in CLI/MCP. */
export function quotasMarkdown(data: unknown): string {
  const lines = ['**Subscription quotas**'];
  const raw = isObject(data) && Array.isArray(data.pools) ? data.pools.filter(isObject) : [];
  if (raw.length === 0) {
    lines.push('', 'No subscription pools are configured.');
    return lines.join('\n');
  }
  for (const entry of raw) {
    // The windows are decoded on their own, so a bad one doesn't hide the pool.
    const { windows: rawWindows, ...rest } = entry;
    const [pool] = decodeEach(QuotaPoolSchema, [rest]);
    if (!pool) continue;
    const provider = pool.provider || pool.id || 'pool';
    let head = `- **${provider}**${pool.account && pool.account !== provider ? ` (${pool.account})` : ''}`;
    if (pool.stale) head += ' — _stale data_';
    lines.push(head);
    const windows = decodeEach(QuotaWindowSchema, rawWindows);
    if (windows.length === 0) {
      lines.push('  - no quota windows reported');
      continue;
    }
    for (const win of windows) {
      const parts = [formatPercent(win.percent) ?? '—', win.active ? win.paceStatus || 'unknown pace' : 'idle'];
      const resets = isoUtc(win.resetsAt);
      if (resets) parts.push(`resets ${resets}`);
      lines.push(`  - ${win.shortLabel || win.label || win.window || 'window'}: ${parts.join(' · ')}`);
    }
  }
  return lines.join('\n');
}

/** When Supply Depot answered; the pools themselves are decoded one by one. */
function poolsReadAt(data: unknown): string | undefined {
  try {
    return isObject(data) ? isoUtc(decodeWire(ListPoolsResponseSchema, { at: data.at }).at) : undefined;
  } catch {
    return undefined;
  }
}

/** Supply Depot, or `allot`, its name on Forts not yet upgraded to v0.5.0. */
const quotaService = (list: ServiceInfo[]): ServiceInfo | undefined =>
  connected(list, 'supply-depot') ?? connected(list, 'allot');

const quotas: CommandDef = {
  descriptor: {
    name: 'quotas',
    description: 'Show subscription pool quotas and pacing',
    usage: '/quotas [--share]',
    service: 'supply-depot',
  },
  // The command works without the service's UI, so only connectivity gates it.
  available: (list) => !!quotaService(list),
  async execute(_args, fort, list, signal) {
    const svc = quotaService(list);
    const res = await getJson(`${apiBase(fort, svc?.name ?? 'supply-depot')}/pools`, 'Supply Depot', signal);
    if (!res.ok) return res;
    const data = res.body;
    const result: SlashCommandResult = {
      ok: true,
      kind: 'quotas',
      title: 'Subscription quotas',
      fetchedAt: poolsReadAt(data) ?? new Date().toISOString(),
      data,
      markdown: quotasMarkdown(data),
      shareable: true,
    };
    if (svc?.ui === true) {
      const route = entityRoute(svc.route || '/quotas', fort);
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

const itemsOf = (body: unknown): WorkItemRow[] =>
  decodeEach(WorkItemRowSchema, listEntries(body, 'items')).filter((item) => item.id);

const itemRoute = (item: WorkItemRow, fort: string): string | null =>
  entityRoute(item.url || `/flow/work-items/${encodeURIComponent(item.id)}`, fort);

function itemsUrl(fort: string, query: string, limit: number): string {
  return `${apiBase(fort, 'flow')}/items?q=${encodeURIComponent(query)}&limit=${limit}`;
}

function go(route: string): SlashCommandResult {
  navigateEntity(route);
  return { ok: true, kind: 'navigate', route, shareable: false };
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
      const id = item.id;
      const completion: SlashCommandCompletion = {
        id,
        label: item.title || id,
        subtitle: item.instanceName ? `${id} · ${item.instanceName}` : id,
      };
      if (item.status) completion.badge = item.status;
      if (item.tone) completion.tone = item.tone;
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

/** The entries as their type's JSON; a malformed one is left out. */
const typed = <S extends DescMessage>(schema: S, raw: unknown[]): Item[] =>
  decodeEach(schema, raw).map((message) => wireObject(schema, message));

/** GETs a list for a portal. Without `schema`, Proto has no type for its entries (`docs/service-calls.json`). */
async function fetchList(
  url: string,
  label: string,
  signal: AbortSignal | undefined,
  keys: string[],
  schema?: DescMessage,
): Promise<{ ok: true; items: Item[] } | Failure> {
  const res = await getJson(url, label, signal);
  if (!res.ok) return res;
  const items = listOf(res.body, ...keys);
  return { ok: true, items: schema ? typed(schema, items) : items };
}

/** GETs one entity; undefined on any failure (the caller falls back to search). */
async function fetchEntity(
  url: string,
  label: string,
  signal: AbortSignal | undefined,
  keys: string[],
  schema: DescMessage,
): Promise<Item | undefined> {
  const res = await getJson(url, label, signal);
  const raw = res.ok ? entityOf(res.body, ...keys) : undefined;
  return raw && typed(schema, [raw])[0];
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
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'flow')}/milestones`, 'Flow', signal, ['milestones', 'items'], MilestoneSchema),
  fields: (m) => [m.name, m.id],
  key: (m) => str(m.id),
  completion: (m, id) => withOptional({ id, label: str(m.name) ?? id }, { subtitle: id, badge: m.status }),
  route: (_m, id) => `/flow/milestones/${enc(id)}`,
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
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'hive')}/agents`, 'Hive', signal, ['agents', 'items'], AgentRecordSchema),
  fields: (a) => [a.name, a.id, a.assigned_role, a.project],
  key: (a) => str(a.id),
  completion: (a, id) =>
    withOptional(
      { id, label: str(a.name) ?? id },
      { subtitle: [id, str(a.assigned_role), str(a.project)].filter(Boolean).join(' · ') },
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
    const found = await fetchEntity(`${combineBase(fort)}/repos/${encodeRepo(m[1])}/pulls/${m[2]}`, 'Combine', signal, ['pull'], PullRequestSchema);
    if (!found) return null;
    return entityRoute(prRoute(query), fort);
  },
});

/** What was submitted: a job's kind, lane and labels are in there. */
const jobSpec = (j: Item): Item => (isObject(j.spec) ? j.spec : {});

const job = portal({
  descriptor: {
    name: 'job',
    description: 'Jump to a Nexus job',
    usage: '/job <id or query>',
    argPlaceholder: 'job id, owner or state',
    hasCompletions: true,
    service: 'nexus',
  },
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'nexus')}/jobs?limit=50`, 'Nexus', signal, ['jobs', 'items'], JobSchema),
  fields: (j) => [j.id, j.owner, j.state, jobSpec(j).kind, jobSpec(j).lane, jobSpec(j).labels],
  key: (j) => str(j.id),
  completion: (j, id) =>
    withOptional(
      { id, label: id },
      { subtitle: [str(j.owner), str(jobSpec(j).kind) ?? str(jobSpec(j).lane) ?? str(j.server_key)].filter(Boolean).join(' · '), badge: j.state },
    ),
  route: (_j, id) => `/nexus/jobs/${enc(id)}`,
  async direct(query, fort, signal) {
    if (!SINGLE_TOKEN.test(query)) return null;
    const found = await fetchEntity(`${apiBase(fort, 'nexus')}/jobs/${enc(query)}`, 'Nexus', signal, ['job'], JobSchema);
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
  fetchItems: (fort, _q, _limit, signal) => fetchList(`${apiBase(fort, 'nexus')}/vms`, 'Nexus', signal, ['vms', 'items'], VmSchema),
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
    const found = await fetchEntity(`${apiBase(fort, 'nexus')}/vms/${enc(query)}`, 'Nexus', signal, ['vm'], VmSchema);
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
      if (app.commands?.length) out.commands = app.commands.map((c) => ({ ...c }));
      if (installed && svc?.ui === true) {
        const route = entityRoute(svc.route || `/${app.name}`, fort);
        if (route) out.openRoute = route;
      }
      apps.push(out);
    }
    const storeRoute = query ? `${storeBase}?q=${enc(query)}` : storeBase;
    const categories = [...new Set(allApps.map((a) => a.category))].sort();
    return {
      ok: true,
      kind: 'armory',
      query,
      categories,
      storeRoute,
      apps,
      markdown: armoryMarkdown({ query, apps, storeRoute }),
      shareable: false,
    };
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
  async execute(_args, fort, list) {
    const listed = resolveTable(fort, list).listed.map((r) => r.descriptor);
    return { ok: true, kind: 'markdown', title: 'WorkFort commands', body: helpBody(listed), shareable: true };
  },
};

// --- Service manifests (declarative commands, v1) ---------------------------

/** How long a manifest fetch may take. */
const MANIFEST_TIMEOUT_MS = 10_000;
/** A failed manifest fetch is retried after this long (or when the service changes). */
export const MANIFEST_RETRY_MS = 60_000;

interface ManifestEntry {
  key: string;
  status: 'loading' | 'ready' | 'error';
  commands: ManifestCommand[];
  errors: string[];
  at: number;
  promise: Promise<void>;
}

/** fort -> service name -> manifest. */
const manifestCache = new Map<string, Map<string, ManifestEntry>>();
const manifestListeners = new Set<() => void>();

function notifyManifestListeners(): void {
  for (const cb of [...manifestListeners]) {
    try {
      cb();
    } catch (err) {
      console.error(err);
    }
  }
}

/**
 * A connected, enabled fort-wide service advertising a valid `commands_path`.
 * Hosted services are left out: there can be hundreds, each a request, and the
 * fort's slash commands aren't a project's to add to.
 */
function advertisesManifest(s: ServiceInfo): boolean {
  return !s.project_id && s.enabled !== false && s.connected === true && isSafeCommandsPath(s.commands_path);
}

function manifestKey(fort: string, s: ServiceInfo): string {
  return JSON.stringify([fort, s.name, s.commands_path ?? '', s.ui_hash || s.version || '']);
}

/** Drops cached manifests of services that disconnected, stopped advertising or changed. */
function pruneManifests(fort: string, list: ServiceInfo[]): void {
  const byService = manifestCache.get(fort);
  if (!byService) return;
  for (const [name, entry] of byService) {
    const s = list.find((x) => x.name === name);
    if (!s || !advertisesManifest(s) || manifestKey(fort, s) !== entry.key) byService.delete(name);
  }
  if (byService.size === 0) manifestCache.delete(fort);
}

async function loadManifest(fort: string, s: ServiceInfo, entry: ManifestEntry): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MANIFEST_TIMEOUT_MS);
  try {
    const res = await window.fetch(`/forts/${enc(fort)}/api/${enc(s.name)}${s.commands_path}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parsed = parseCommandManifest(await readLimitedJson(res, MANIFEST_MAX_BYTES));
    entry.commands = parsed.commands;
    entry.errors = parsed.errors;
    entry.status = 'ready';
  } catch (err) {
    entry.commands = [];
    entry.errors = [err instanceof Error ? err.message : String(err)];
    entry.status = 'error';
  } finally {
    clearTimeout(timer);
    entry.at = Date.now();
  }
  if (manifestCache.get(fort)?.get(s.name) === entry) notifyManifestListeners();
}

/**
 * Starts fetching the manifests the fort's services advertise and not yet
 * cached; resolves when every pending fetch has settled. Never rejects.
 */
function ensureManifests(fort: string, list: ServiceInfo[]): Promise<void> {
  pruneManifests(fort, list);
  const pending: Promise<void>[] = [];
  for (const s of list) {
    if (!advertisesManifest(s)) continue;
    const key = manifestKey(fort, s);
    const current = manifestCache.get(fort)?.get(s.name);
    if (current && current.key === key && (current.status !== 'error' || Date.now() - current.at < MANIFEST_RETRY_MS)) {
      if (current.status === 'loading') pending.push(current.promise);
      continue;
    }
    const entry: ManifestEntry = { key, status: 'loading', commands: [], errors: [], at: Date.now(), promise: Promise.resolve() };
    let byService = manifestCache.get(fort);
    if (!byService) manifestCache.set(fort, (byService = new Map()));
    byService.set(s.name, entry);
    entry.promise = loadManifest(fort, s, entry);
    pending.push(entry.promise);
  }
  return Promise.all(pending).then(() => undefined);
}

/** Waits for `promise`, rejecting with the abort reason when `signal` aborts first. */
function untilSettled(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

/** Service changes (connect, disconnect, new `ui_hash`/`commands_path`) refresh the active fort's manifests. */
function refreshActiveManifests(): void {
  const fort = fortName();
  if (fort) void ensureManifests(fort, services());
}

function usageOf(cmd: ManifestCommand): string {
  return cmd.usage ?? `/${cmd.name}${cmd.argPlaceholder ? ` <${cmd.argPlaceholder}>` : ''}`;
}

/** Full Scope route prefix of a service's UI, or null when its route is unsafe. */
function serviceRoutePrefix(fort: string, s: ServiceInfo): string | null {
  const route = s.route || `/${s.name}`;
  if (route === '/' || !isSafeServicePath(route)) return null;
  return `/forts/${enc(fort)}${route.replace(/\/$/, '')}`;
}

/** Where routes a service answers with may lead. */
const uiPrefixOf = (fort: string, s: ServiceInfo): UiPrefix => (s.ui === true ? serviceRoutePrefix(fort, s) : undefined);

function endpointFailure(status: number, label: string): Failure {
  if (status === 401 || status === 403) return fail('forbidden', `You do not have access to ${label}.`);
  if (status === 404) return fail('not_found', `${label} has nothing for that command.`);
  if (status === 400 || status === 422) return fail('invalid', `${label} rejected the command arguments.`);
  return fail('failed', `${label} request failed (HTTP ${status}).`);
}

async function runMarkdownEndpoint(
  cmd: ManifestCommand,
  endpoint: string,
  title: string | undefined,
  arg: string,
  fort: string,
  s: ServiceInfo,
  signal: AbortSignal | undefined,
): Promise<SlashCommandResult> {
  const label = s.label || s.name;
  const path = substituteArg(endpoint, arg);
  const url = path ? joinUnder(`/forts/${enc(fort)}/api/${enc(s.name)}`, path) : null;
  if (!url) return fail('invalid', `Usage: ${usageOf(cmd)}`);
  let res: Response;
  try {
    res = await window.fetch(url, { signal, headers: { accept: 'application/json' } });
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    return fail('failed', `${label} request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) return endpointFailure(res.status, label);
  let answer: SlashCommandAnswer;
  let rawSummary: unknown;
  try {
    const raw = await readLimitedJson(res, ENDPOINT_MAX_BYTES);
    // The summary is decoded on its own, so a bad one doesn't cost the body.
    if (isObject(raw)) {
      rawSummary = raw.summary;
      delete raw.summary;
    }
    answer = decodeWire(SlashCommandAnswerSchema, raw);
  } catch {
    if (signal?.aborted) throw abortError(signal);
    return fail('failed', `${label} returned an invalid response.`);
  }
  if (answer.body === undefined) return fail('failed', `${label} returned an invalid response.`);
  const out: SlashCommandResult = {
    ok: true,
    kind: 'markdown',
    body: answer.body,
    // Monotonic: either side saying "not shareable" wins.
    shareable: cmd.shareable && (answer.shareable ?? true),
  };
  const resTitle = answer.title.length <= 120 ? answer.title.trim() || undefined : undefined;
  const finalTitle = resTitle ?? title;
  if (finalTitle) out.title = finalTitle;
  const summary = parseSummary(rawSummary, uiPrefixOf(fort, s));
  if (summary) out.summary = summary;
  return out;
}

/** What answers of a service depend on, besides the user. */
const discoveryKey = (fort: string, s: ServiceInfo): string => JSON.stringify([manifestKey(fort, s), s.route, s.ui]);

/**
 * Asks a command's `completions_endpoint`. Nothing is kept: every call asks as
 * the current user. In the active fort the request is dropped when the fort or
 * the service changes meanwhile. Rejects only when `signal` aborts.
 */
async function requestCompletions(
  endpoint: string,
  query: string,
  limit: number,
  fort: string,
  s: ServiceInfo,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; items: SlashCommandCompletion[] } | Failure> {
  const label = s.label || s.name;
  if (byteLength(query) > COMPLETIONS_QUERY_MAX_BYTES) return fail('invalid', `That is too long to look up in ${label}.`);
  const path = joinUnder(`/forts/${enc(fort)}/api/${enc(s.name)}`, endpoint);
  if (!path) return fail('failed', `${label} request failed.`);
  const url = `${path}?${new URLSearchParams({ q: query, limit: String(limit) })}`;

  throwIfAborted(signal);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const key = discoveryKey(fort, s);
  const unsubscribe =
    fort === fortName()
      ? subscribeServices(() => {
          const now = fort === fortName() ? connected(services(), s.name) : undefined;
          if (!now || discoveryKey(fort, now) !== key) controller.abort();
        })
      : undefined;
  try {
    const res = await window.fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    const failure = res.ok ? undefined : endpointFailure(res.status, label);
    const raw = failure ? undefined : await readLimitedJson(res, ENDPOINT_MAX_BYTES);
    // An answer that was already there when the request was dropped is dropped too.
    if (controller.signal.aborted) throw abortError(controller.signal);
    return failure ?? { ok: true, items: parseCompletions(raw, limit, uiPrefixOf(fort, s)) };
  } catch {
    throwIfAborted(signal);
    if (controller.signal.aborted) return fail('unavailable', `${label} changed in the meantime. Try again.`);
    return fail('failed', `${label} request failed or returned an invalid response.`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    unsubscribe?.();
  }
}

/** A command declared in a service manifest. */
function manifestDef(svc: ServiceInfo, cmd: ManifestCommand): CommandDef {
  const descriptor: SlashCommandDescriptor = {
    name: cmd.name,
    description: cmd.description,
    service: svc.name,
    hasCompletions: !!cmd.completionsEndpoint,
  };
  const endpoint = cmd.completionsEndpoint;
  if (cmd.usage) descriptor.usage = cmd.usage;
  if (cmd.aliases.length) descriptor.aliases = [...cmd.aliases];
  if (cmd.argPlaceholder) descriptor.argPlaceholder = cmd.argPlaceholder;
  return {
    descriptor,
    available(list) {
      const s = connected(list, svc.name);
      return !!s && (cmd.action.kind !== 'navigate' || s.ui === true);
    },
    complete: endpoint
      ? async (query, fort, signal) => {
          const found = await requestCompletions(endpoint, query.trim(), COMPLETIONS_MAX_ITEMS, fort, svc, signal);
          return found.ok ? found.items : [];
        }
      : undefined,
    async execute(args, fort, list, signal) {
      let arg = args.trim();
      if (cmd.requiresArg && !arg) return fail('invalid', `Usage: ${usageOf(cmd)}`);
      const s = connected(list, svc.name) ?? svc;
      const action = cmd.action;
      if (action.kind === 'navigate') {
        if (endpoint && arg) {
          // The service says what the argument means; without an answer nothing opens.
          const found = await requestCompletions(endpoint, arg, 1, fort, s, signal);
          if (!found.ok) return found;
          const [item] = found.items;
          if (!item) return fail('not_found', `Nothing in ${s.label || s.name} matches "${arg}".`);
          if (item.route) return go(item.route);
          arg = item.id;
        }
        let path: string | null;
        if (!action.route.includes('{arg}')) path = action.route;
        else if (arg) path = substituteArg(action.route, arg);
        else if (action.emptyRoute) path = action.emptyRoute;
        else return fail('invalid', `Usage: ${usageOf(cmd)}`);
        const prefix = serviceRoutePrefix(fort, s);
        const route = prefix && path ? joinUnder(prefix, path) : null;
        if (!route) return fail('invalid', `Usage: ${usageOf(cmd)}`);
        return go(route);
      }
      if ('body' in action) {
        const out: SlashCommandResult = { ok: true, kind: 'markdown', body: action.body, shareable: cmd.shareable };
        if (action.title) out.title = action.title;
        return out;
      }
      return runMarkdownEndpoint(cmd, action.endpoint, action.title, arg, fort, s, signal);
    },
  };
}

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

/** Core commands (`service: 'scope'`) are reserved: never shadowed, never prefixed. */
const isCore = (c: CommandDef) => c.descriptor.service === 'scope';

interface Resolved {
  def: CommandDef;
  descriptor: SlashCommandDescriptor;
}

interface CommandTable {
  listed: Resolved[];
  /** Invocation (`name`, `alias`, `service:name`, `service:alias`) -> command. */
  lookup: Map<string, Resolved>;
  /** Bare names claimed by several services -> their canonical invocations. */
  ambiguous: Map<string, string[]>;
}

function copyDescriptor(d: SlashCommandDescriptor): SlashCommandDescriptor {
  return d.aliases ? { ...d, aliases: [...d.aliases] } : { ...d };
}

/** Rewrites `/name …` in a usage line to the name actually invocable. */
function rewriteUsage(usage: string | undefined, name: string, invocable: string): string | undefined {
  if (!usage || name === invocable) return usage;
  const prefix = `/${name}`;
  if (usage === prefix || usage.startsWith(`${prefix} `)) return `/${invocable}${usage.slice(prefix.length)}`;
  return usage;
}

/**
 * The commands available for `list`, with deterministic names: core commands
 * keep theirs; a service command keeps its bare name only when no core
 * command and no other service claims it (otherwise every claimant falls back
 * to `/<service>:<name>`); colliding aliases are dropped.
 */
function resolveTable(fort: string, list: ServiceInfo[]): CommandTable {
  const core = COMMANDS.filter((c) => isCore(c) && c.available(list));
  const builtins = COMMANDS.filter((c) => !isCore(c) && c.available(list));
  const builtinKeys = new Set(builtins.map((c) => `${c.descriptor.service}:${c.descriptor.name}`));

  const declared: CommandDef[] = [];
  const byService = fort ? manifestCache.get(fort) : undefined;
  if (byService) {
    for (const s of [...list].sort((a, b) => a.name.localeCompare(b.name))) {
      const entry = byService.get(s.name);
      if (!entry || entry.status !== 'ready' || !advertisesManifest(s) || entry.key !== manifestKey(fort, s)) continue;
      for (const cmd of entry.commands) {
        // A built-in the service also declares stays the built-in while Scope still has it.
        if (builtinKeys.has(`${s.name}:${cmd.name}`)) continue;
        const def = manifestDef(s, cmd);
        if (def.available(list)) declared.push(def);
      }
    }
  }

  const coreNames = new Set(core.flatMap((c) => [c.descriptor.name, ...(c.descriptor.aliases ?? [])]));
  const serviceCmds = [...builtins, ...declared];
  const owners = new Map<string, Set<string>>();
  const aliasClaims = new Map<string, number>();
  for (const c of serviceCmds) {
    const set = owners.get(c.descriptor.name) ?? new Set<string>();
    set.add(c.descriptor.service);
    owners.set(c.descriptor.name, set);
    for (const a of c.descriptor.aliases ?? []) aliasClaims.set(a, (aliasClaims.get(a) ?? 0) + 1);
  }

  const lookup = new Map<string, Resolved>();
  const ambiguous = new Map<string, string[]>();
  const claim = (key: string, r: Resolved) => {
    if (!lookup.has(key)) lookup.set(key, r);
  };

  const coreResolved: Resolved[] = core.map((def) => ({ def, descriptor: copyDescriptor(def.descriptor) }));
  for (const r of coreResolved) {
    claim(r.def.descriptor.name, r);
    for (const a of r.def.descriptor.aliases ?? []) claim(a, r);
    claim(`scope:${r.def.descriptor.name}`, r);
  }

  const serviceResolved: { r: Resolved; bare: boolean; aliases: string[] }[] = [];
  for (const def of serviceCmds) {
    const { name, service } = def.descriptor;
    const canonical = `${service}:${name}`;
    const bare = !coreNames.has(name) && owners.get(name)?.size === 1;
    const aliases = (def.descriptor.aliases ?? []).filter(
      (a) => !coreNames.has(a) && !owners.has(a) && aliasClaims.get(a) === 1,
    );
    const descriptor: SlashCommandDescriptor = { ...def.descriptor, name: bare ? name : canonical };
    delete descriptor.aliases;
    if (aliases.length) descriptor.aliases = aliases;
    const usage = rewriteUsage(def.descriptor.usage, name, descriptor.name);
    if (usage) descriptor.usage = usage;
    const label = connected(list, service)?.label;
    if (label) descriptor.serviceLabel = label;
    if (!bare && !coreNames.has(name)) ambiguous.set(name, [...(ambiguous.get(name) ?? []), canonical]);
    serviceResolved.push({ r: { def, descriptor }, bare, aliases });
  }
  // Canonical names first, so a `service:alias` never shadows a `service:name`.
  for (const { r } of serviceResolved) claim(`${r.def.descriptor.service}:${r.def.descriptor.name}`, r);
  for (const { r, bare } of serviceResolved) if (bare) claim(r.def.descriptor.name, r);
  for (const { r, aliases } of serviceResolved) for (const a of aliases) claim(a, r);
  for (const { r } of serviceResolved) {
    for (const a of r.def.descriptor.aliases ?? []) claim(`${r.def.descriptor.service}:${a}`, r);
  }

  // Listed in registry order, then declared commands by service.
  const order = new Map(COMMANDS.map((c, i) => [c, i]));
  const listed = [...coreResolved, ...serviceResolved.map((x) => x.r)].sort(
    (a, b) => (order.get(a.def) ?? COMMANDS.length) - (order.get(b.def) ?? COMMANDS.length),
  );
  return { listed, lookup, ambiguous };
}

function normalizeName(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^\/+/, '').toLowerCase() : '';
}

/** A built-in by name, alias or `service:name`, regardless of availability. */
function findBuiltin(key: string): CommandDef | undefined {
  return COMMANDS.find((c) => {
    const { name, service, aliases } = c.descriptor;
    return name === key || aliases?.includes(key) || `${service}:${name}` === key || !!aliases?.some((a) => `${service}:${a}` === key);
  });
}

/** Services and command table of a fort, after its pending manifest fetches settle. */
async function tableFor(fort: string, signal: AbortSignal | undefined): Promise<{ list: ServiceInfo[]; table: CommandTable }> {
  const list = fort ? await fortServices(fort) : [];
  throwIfAborted(signal);
  if (fort) await untilSettled(ensureManifests(fort, list), signal);
  return { list, table: resolveTable(fort, list) };
}

/** Commands available in the given/active fort. Manifests still loading appear once they settle (see `subscribe`). */
export async function listCommands(opts?: { fort?: string }): Promise<SlashCommandDescriptor[]> {
  const fort = resolveFort(opts?.fort);
  const list = fort ? await fortServices(fort) : [];
  if (fort) void ensureManifests(fort, list);
  return resolveTable(fort, list).listed.map((r) => copyDescriptor(r.descriptor));
}

export async function completeCommand(
  name: string,
  query: string,
  ctx?: SlashCommandContext,
): Promise<SlashCommandCompletion[]> {
  const signal = ctx?.signal;
  throwIfAborted(signal);
  const key = normalizeName(name);
  if (!key) return [];
  const fort = resolveFort(ctx?.fort);
  if (!fort) return [];
  const { table } = await tableFor(fort, signal);
  const cmd = table.lookup.get(key)?.def;
  if (!cmd?.complete) return [];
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
  const key = normalizeName(name);
  if (!key) return fail('not_found', 'Unknown command /. Try /help.');
  const fort = resolveFort(ctx?.fort);
  const { list, table } = await tableFor(fort, signal);
  const found = table.lookup.get(key);
  if (!found) {
    const claimants = table.ambiguous.get(key);
    if (claimants) {
      return fail('invalid', `/${key} is provided by several services; use ${claimants.map((c) => `/${c}`).join(' or ')}.`);
    }
    const builtin = findBuiltin(key);
    // An available built-in missing from the table lost this name to a collision.
    if (builtin && !builtin.available(list)) {
      return fail('unavailable', `/${builtin.descriptor.name} is unavailable: ${builtin.descriptor.service} is not connected in this fort.`);
    }
    return fail('not_found', `Unknown command /${key}. Try /help.`);
  }
  try {
    const result = await found.def.execute(typeof args === 'string' ? args : '', fort, list, signal);
    throwIfAborted(signal);
    return result;
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    return fail('failed', err instanceof Error ? err.message : String(err));
  }
}

/** Fires when services change or a service's command manifest finishes loading. */
export function subscribeCommands(cb: () => void): () => void {
  if (typeof cb !== 'function') return () => {};
  const unsubscribe = subscribeServices(() => {
    refreshActiveManifests();
    cb();
  });
  // A wrapper per subscription, so subscribing the same callback twice is undone one at a time.
  const onManifest = () => cb();
  manifestListeners.add(onManifest);
  return () => {
    unsubscribe();
    manifestListeners.delete(onManifest);
  };
}

/** Test hook: clears the completion route cache, the Armory catalog cache and the manifest cache. */
export function clearCommandCaches(): void {
  routeCache.clear();
  catalogCache = null;
  manifestCache.clear();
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
