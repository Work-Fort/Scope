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
  | { ok: true; kind: 'markdown'; title?: string; body: string }
  | { ok: true; kind: 'navigate'; route: string }
  | { ok: false; code: SlashCommandErrorCode; message: string };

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
      if (route) cacheRoute(`${fort}:${id}`, route);
    }
    return out;
  },
  async execute(args, fort, _list, signal) {
    const query = args.trim();
    if (!query) return fail('invalid', 'Usage: /workitem <id or query>');

    const cached = routeCache.get(`${fort}:${query}`);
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

const COMMANDS: readonly CommandDef[] = Object.freeze([help, quotas, workitem]);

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

/** Test hook: clears the work item completion route cache. */
export function clearCommandCaches(): void {
  routeCache.clear();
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
