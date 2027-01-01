import { SlashCommandAnswerSchema, type SlashCommandAnswer } from '@workfort/proto';
import type { ServiceInfo } from './api';
import {
  abortError,
  activeFort,
  entityRoute,
  fortServices,
  navigateEntity,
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
} from './app-catalog';
import { listCatalogSources, readSource, type CatalogSource, type SourceCatalog } from './catalog-sources';
import { sanitizeIconKey } from './service-metadata';
import { SCOPE_VERSION, SHELL_LIBRARIES } from './version';
import { decodeWire } from './wire';

/**
 * Host slash-command bridge exposed to service remotes as `window.__WORKFORT_COMMANDS__`.
 *
 * Remotes with a composer (Sharkfin) list, complete and run WorkFort slash
 * commands through Scope. Scope owns the registry and gates each command on
 * its owning service being connected in the fort; results are typed so the
 * caller renders them (markdown, navigation).
 *
 * Scope itself only has its core commands (`/help`, `/armory`). Services
 * declare theirs in a manifest (`commands_path`, see `command-manifests.ts`). Every service
 * command is invocable as `/<service>:<name>`; the bare `/<name>` only when no
 * core command and no other service claims it.
 *
 * Installed at startup, before remotes mount, on desktop, Android and the web.
 */
export interface SlashCommandDescriptor {
  /** What to invoke: a bare name (`status`) or `<service>:<name>` when the bare name collides. */
  name: string;
  description: string;
  usage?: string;
  service: string;
  /** Display label of the owning service, when it has one. */
  serviceLabel?: string;
  /** Symbolic icon key of the owning service (`ServiceInfo.icon`), when it has a valid one. Never markup or a URL. */
  serviceIcon?: string;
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

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function go(route: string): SlashCommandResult {
  navigateEntity(route);
  return { ok: true, kind: 'navigate', route, shareable: false };
}

const enc = encodeURIComponent;

// --- /armory -------------------------------------------------------------

/** How long a fetched catalog is reused; installed state is always read live. */
export const ARMORY_CATALOG_TTL_MS = 60_000;

const catalogCache = new Map<string, { at: number; promise: Promise<SourceCatalog> }>();

/** The catalog of a source, by its address: another fort can have it under another name. */
async function loadArmoryCatalog(source: CatalogSource): Promise<SourceCatalog> {
  const now = Date.now();
  let entry = catalogCache.get(source.url);
  if (!entry || now - entry.at >= ARMORY_CATALOG_TTL_MS) {
    entry = { at: now, promise: readSource(source) };
    catalogCache.set(source.url, entry);
  }
  const read = await entry.promise;
  // A failed fetch is not cached.
  if (read.error !== undefined && catalogCache.get(source.url) === entry) catalogCache.delete(source.url);
  return { ...read, source, apps: read.apps.map(({ app }) => ({ app, source })) };
}

/**
 * The apps of all the fort's sources. The list itself is always read live, so a
 * removed source is gone at once; only when no source answers is it a failure.
 */
async function loadArmoryApps(fort: string, signal: AbortSignal | undefined) {
  const { sources } = await listCatalogSources(fort, signal);
  const read = await Promise.all(sources.map(loadArmoryCatalog));
  if (read.length > 0 && read.every((r) => r.error !== undefined)) throw new Error(read[0]!.error);
  return read.flatMap((r) => r.apps);
}

/** Names Pylon's admin API has registered (operators only; empty otherwise). */
async function adminServiceNames(fort: string, signal: AbortSignal | undefined): Promise<Set<string>> {
  const names = new Set<string>();
  let body: unknown;
  try {
    const res = await window.fetch(`/forts/${enc(fort)}/api/admin/services`, { signal });
    if (!res.ok) return names;
    body = await res.json();
  } catch {
    throwIfAborted(signal);
    return names;
  }
  const list = isObject(body) ? body.services : body;
  for (const rec of Array.isArray(list) ? list : []) {
    if (isObject(rec) && typeof rec.name === 'string' && rec.name) names.add(rec.name);
  }
  return names;
}

function mdEscape(text: string): string {
  return text.replace(/([\\`*_[\]<>|])/g, '\\$1');
}

/** Markdown fallback of an `/armory` result for readers without the card. */
export function armoryMarkdown(result: Pick<ArmoryResult, 'query' | 'apps' | 'storeRoute'>): string {
  const head = result.query ? `**WorkFort Apps:** apps matching “${mdEscape(result.query)}”` : '**WorkFort Apps**';
  const lines = [head, ''];
  if (result.apps.length === 0) {
    lines.push(result.query ? 'No apps match.' : 'The catalog has no apps yet.');
  }
  for (const app of result.apps) {
    const parts = [`v${mdEscape(app.version)}`, app.status === 'installed' ? 'installed' : 'available'];
    if (!app.compatible) parts.push('upgrade required');
    lines.push(`- **${mdEscape(app.label)}:** ${mdEscape(app.tagline)} (${parts.join(' · ')})`);
  }
  lines.push('', `Open Apps: ${result.storeRoute}`);
  return lines.join('\n');
}

const armory: CommandDef = {
  descriptor: {
    name: 'armory',
    description: 'Browse the WorkFort Apps catalog',
    usage: '/armory [query]',
    argPlaceholder: '[query]',
    service: 'scope',
  },
  async execute(args, fort, list, signal) {
    if (!fort) return fail('unavailable', 'Open a Fort to browse WorkFort Apps.');
    const query = args.trim();
    const [catalog, adminNames] = await Promise.all([
      loadArmoryApps(fort, signal).then(
        (listed) => ({ ok: true as const, listed }),
        (err: unknown) => fail('unavailable', `The WorkFort Apps catalog could not be loaded: ${err instanceof Error ? err.message : String(err)}`),
      ),
      adminServiceNames(fort, signal),
    ]);
    throwIfAborted(signal);
    if (!catalog.ok) return catalog;

    const encodedFort = enc(fort);
    const storeBase = `/forts/${encodedFort}/apps`;
    const versions = { scope: SCOPE_VERSION, voidableUi: SHELL_LIBRARIES['@voidable/ui'] };
    const allApps = catalog.listed.map(({ app }) => app);
    const count = (id: string) => allApps.filter((a) => a.id === id).length;
    const q = query.toLowerCase();
    const apps: ArmoryApp[] = [];
    for (const { app, source } of catalog.listed) {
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
        installRoute: `${storeBase}?install=${enc(app.id)}${count(app.id) > 1 ? `&source=${enc(source.id)}` : ''}`,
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
    lines.push(`- \`${cmd.usage ?? `/${cmd.name}`}\`${aliases}: ${cmd.description}`);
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

/** Scope's own commands. Their names are reserved: never shadowed, never prefixed. */
const COMMANDS: readonly CommandDef[] = Object.freeze([help, armory]);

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
  const declared: CommandDef[] = [];
  const byService = fort ? manifestCache.get(fort) : undefined;
  if (byService) {
    for (const s of [...list].sort((a, b) => a.name.localeCompare(b.name))) {
      const entry = byService.get(s.name);
      if (!entry || entry.status !== 'ready' || !advertisesManifest(s) || entry.key !== manifestKey(fort, s)) continue;
      for (const cmd of entry.commands) {
        // Without a UI there is nowhere to go.
        if (cmd.action.kind !== 'navigate' || s.ui === true) declared.push(manifestDef(s, cmd));
      }
    }
  }

  const coreNames = new Set(COMMANDS.flatMap((c) => [c.descriptor.name, ...(c.descriptor.aliases ?? [])]));
  const owners = new Map<string, Set<string>>();
  const aliasClaims = new Map<string, number>();
  for (const c of declared) {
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

  const coreResolved: Resolved[] = COMMANDS.map((def) => ({ def, descriptor: copyDescriptor(def.descriptor) }));
  for (const r of coreResolved) {
    claim(r.def.descriptor.name, r);
    for (const a of r.def.descriptor.aliases ?? []) claim(a, r);
    claim(`scope:${r.def.descriptor.name}`, r);
  }

  const serviceResolved: { r: Resolved; bare: boolean; aliases: string[] }[] = [];
  for (const def of declared) {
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
    const owner = connected(list, service);
    if (owner?.label) descriptor.serviceLabel = owner.label;
    const icon = sanitizeIconKey(owner?.icon);
    if (icon) descriptor.serviceIcon = icon;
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

  const listed = [...coreResolved, ...serviceResolved.map((x) => x.r)];
  return { listed, lookup, ambiguous };
}

function normalizeName(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^\/+/, '').toLowerCase() : '';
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

/** Test hook: clears the Armory catalog cache and the manifest cache. */
export function clearCommandCaches(): void {
  catalogCache.clear();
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
