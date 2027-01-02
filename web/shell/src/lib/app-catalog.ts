/**
 * The WorkFort App Store catalog: `catalog.json` v1 (frozen contract,
 * https://docs.workfort.dev/app-store).
 *
 * The catalog is fetched by the browser itself (never through `scope-server`,
 * which so has no SSRF surface) and is untrusted: {@link parseCatalog} checks
 * every field strictly and drops entries that break the contract.
 */
import type { CatalogSecurityScan } from '@workfort/proto';
import { parseSecurityScan } from './security-check';

/**
 * Default catalog, published alongside the WorkFort documentation. Only for a
 * fort whose Pylon keeps no list of sources yet (`catalog-sources.ts`).
 */
export const DEFAULT_CATALOG_URL = 'https://docs.workfort.dev/catalog.json';

/** A service slug: also Pylon's `ServiceManifest.name`. */
export const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Default `/ui/health` manifest path. */
export const DEFAULT_HEALTH_PATH = '/ui/health';

export interface CatalogAuthor {
  name: string;
  url?: string;
}

export interface CatalogVolume {
  name: string;
  mount_path: string;
  kind: 'data' | 'bind';
  read_only: boolean;
  /** For `bind` volumes: whether the operator must supply a host path. */
  required: boolean;
  description: string;
}

export interface CatalogEnvVar {
  name: string;
  required: boolean;
  default?: string;
  secret: boolean;
  generate?: 'random32';
  description: string;
}

export interface CatalogContainer {
  image: string;
  platforms: string[];
  port: number;
  health_path: string;
  volumes: CatalogVolume[];
  env: CatalogEnvVar[];
}

/** A slash command an app provides, previewed in the App Store (not executed from the catalog). */
export interface CatalogCommand {
  name: string;
  description: string;
  usage?: string;
}

/** At most this many `commands` are kept per app. */
export const CATALOG_COMMANDS_MAX = 16;

/** A slash-command name, without the leading `/` (same rule as service command manifests). */
export const CATALOG_COMMAND_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** At most this many `tags` are kept per app, each at most {@link CATALOG_TAG_MAX_LENGTH} characters. */
export const CATALOG_TAGS_MAX = 32;
export const CATALOG_TAG_MAX_LENGTH = 40;

export interface CatalogApp {
  id: string;
  name: string;
  label: string;
  version: string;
  tagline: string;
  description: string;
  category: string;
  /** What else the app is about, besides `category` (optional; see {@link appTags}). */
  tags?: string[];
  author: CatalogAuthor;
  license: string;
  repo_url?: string;
  docs_url?: string;
  icon_url?: string;
  min_voidable_ui?: string;
  min_scope_version?: string;
  /** Slash commands the app provides (preview only; optional). */
  commands?: CatalogCommand[];
  container: CatalogContainer;
}

/** A picture that the catalog stores for a workflow. */
export interface CatalogPreviewAsset {
  digest: string;
  media_type: string;
  alt: string;
  url: string;
}

/**
 * A published workflow (`workfort.armory.v1.CatalogWorkflow`), which Flow imports
 * as a template. What it does is only in its bundle (`workflow-bundle.ts`).
 */
export interface CatalogWorkflow {
  id: string;
  name: string;
  label: string;
  version: string;
  tagline: string;
  description: string;
  category: string;
  tags?: string[];
  author: CatalogAuthor;
  license: string;
  repo_url?: string;
  docs_url?: string;
  icon_url?: string;
  min_flow_version?: string;
  /** SHA-256 of the exact bytes of the bundle, `sha256:...`, and their number. */
  bundle_digest: string;
  bundle_size_bytes: number;
  /** An absolute https URL, or a path on the catalog's host. */
  bundle_url: string;
  preview_assets?: CatalogPreviewAsset[];
  /** Exactly which entry this is, `sha256:...`: an import is bound to it. */
  entry_digest: string;
  /** The security check of this version. Missing means that there was none, never that it passed. */
  security_scan?: CatalogSecurityScan;
}

export interface Catalog {
  schema_version: 1;
  updated_at: string;
  apps: CatalogApp[];
  workflows: CatalogWorkflow[];
}

export interface ParsedCatalog {
  catalog: Catalog;
  /** App entries left out, each with why (`apps[2] (my-app): ...`). */
  warnings: string[];
  /** What the left-out entries call themselves: they are listed, only unusable. */
  skipped: { id?: string; name?: string }[];
  /** As `warnings`, for the workflows: a broken workflow says nothing about the apps. */
  workflowWarnings: string[];
}

/**
 * True when the catalog no longer lists `app`. An entry that was left out as
 * invalid still counts as listed, and one without a name could be any app.
 */
export function isDelisted({ catalog, skipped }: ParsedCatalog, app: { name: string; id?: string }): boolean {
  const same = (e: { id?: string; name?: string }) => e.name === app.name || (app.id !== undefined && e.id === app.id);
  return !catalog.apps.some(same) && !skipped.some((e) => e.name === undefined || same(e));
}

/** The catalog itself breaks the contract (not one app in it). */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogError';
  }
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

class Invalid extends Error {}

function str(o: Obj, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== 'string' || !v.trim()) throw new Invalid(`${path}.${key} must be a non-empty string`);
  return v;
}

function optStr(o: Obj, key: string, path: string): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new Invalid(`${path}.${key} must be a string`);
  return v.trim() ? v : undefined;
}

function optBool(o: Obj, key: string, path: string, fallback: boolean): boolean {
  const v = o[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'boolean') throw new Invalid(`${path}.${key} must be a boolean`);
  return v;
}

/** True for an absolute `http:` or `https:` URL. */
export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function optUrl(o: Obj, key: string, path: string): string | undefined {
  const v = optStr(o, key, path);
  if (v !== undefined && !isHttpUrl(v)) throw new Invalid(`${path}.${key} must be an http(s) URL`);
  return v;
}

function optVersion(o: Obj, key: string, path: string): string | undefined {
  const v = optStr(o, key, path);
  if (v !== undefined && !parseVersion(v)) throw new Invalid(`${path}.${key} must be a version (e.g. "0.37.0")`);
  return v;
}

/**
 * True for an OCI image pinned to a version tag, a digest, or both
 * (`repo:tag@sha256:…`). `:latest` needs a digest. Same rules as
 * `validate_image` in go/scope/internal/local/apps.
 */
export function isPinnedImage(image: string): boolean {
  if (/\s/.test(image)) return false;
  const at = image.indexOf('@');
  const name = at < 0 ? image : image.slice(0, at);
  const last = name.slice(name.lastIndexOf('/') + 1);
  const colon = last.lastIndexOf(':');
  const tag = colon < 0 ? undefined : last.slice(colon + 1);
  if (last === '' || colon === 0) return false;
  if (tag !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) return false;
  if (at >= 0) return /^@sha256:[0-9a-f]{64}$/.test(image.slice(at));
  return tag !== undefined && tag !== 'latest';
}

/** Volume names become YAML keys (`<app>-<name>`) in the generated Compose file. */
export const VOLUME_NAME = /^[a-z0-9][a-z0-9_-]*$/;

function parseVolume(raw: unknown, path: string): CatalogVolume {
  if (!isObj(raw)) throw new Invalid(`${path} must be an object`);
  const kind = raw.kind;
  if (kind !== 'data' && kind !== 'bind') throw new Invalid(`${path}.kind must be "data" or "bind"`);
  const mount_path = str(raw, 'mount_path', path);
  if (!mount_path.startsWith('/')) throw new Invalid(`${path}.mount_path must be an absolute path`);
  const name = str(raw, 'name', path);
  if (!VOLUME_NAME.test(name)) throw new Invalid(`${path}.name must match ${VOLUME_NAME.source}`);
  return {
    name,
    mount_path,
    kind,
    read_only: optBool(raw, 'read_only', path, false),
    required: optBool(raw, 'required', path, true),
    description: str(raw, 'description', path),
  };
}

function parseEnv(raw: unknown, path: string): CatalogEnvVar {
  if (!isObj(raw)) throw new Invalid(`${path} must be an object`);
  const name = str(raw, 'name', path);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Invalid(`${path}.name is not a valid variable name`);
  const generate = raw.generate;
  if (generate !== undefined && generate !== null && generate !== 'random32') {
    throw new Invalid(`${path}.generate must be "random32"`);
  }
  const def = raw.default;
  if (def !== undefined && def !== null && typeof def !== 'string') throw new Invalid(`${path}.default must be a string`);
  const env: CatalogEnvVar = {
    name,
    required: optBool(raw, 'required', path, false),
    secret: optBool(raw, 'secret', path, false),
    description: str(raw, 'description', path),
  };
  if (typeof def === 'string') env.default = def;
  if (generate === 'random32') env.generate = 'random32';
  return env;
}

function parseContainer(raw: unknown, path: string): CatalogContainer {
  if (!isObj(raw)) throw new Invalid(`${path} must be an object`);
  const image = str(raw, 'image', path);
  if (!isPinnedImage(image)) throw new Invalid(`${path}.image must be pinned to a version tag or digest (never :latest)`);
  const platforms = raw.platforms;
  if (!Array.isArray(platforms) || platforms.length === 0 || !platforms.every((p) => typeof p === 'string' && p.trim())) {
    throw new Invalid(`${path}.platforms must be a non-empty list of strings`);
  }
  const port = raw.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Invalid(`${path}.port must be an integer from 1 to 65535`);
  }
  const health_path = optStr(raw, 'health_path', path) ?? DEFAULT_HEALTH_PATH;
  if (!health_path.startsWith('/')) throw new Invalid(`${path}.health_path must start with "/"`);
  const list = (key: string): unknown[] => {
    const v = raw[key];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw new Invalid(`${path}.${key} must be a list`);
    return v;
  };
  const volumes = list('volumes').map((v, i) => parseVolume(v, `${path}.volumes[${i}]`));
  const env = list('env').map((e, i) => parseEnv(e, `${path}.env[${i}]`));
  const dup = <T extends { name: string }>(items: T[], what: string) => {
    const seen = new Set<string>();
    for (const it of items) {
      if (seen.has(it.name)) throw new Invalid(`${path}.${what} has "${it.name}" twice`);
      seen.add(it.name);
    }
  };
  dup(volumes, 'volumes');
  dup(env, 'env');
  return { image, platforms: platforms as string[], port, health_path, volumes, env };
}

/**
 * The optional `commands` preview: forgiving, so a bad entry (or a bad list)
 * never drops the app. Entries that break the rules are skipped, and at most
 * {@link CATALOG_COMMANDS_MAX} are kept.
 */
export function parseCatalogCommands(raw: unknown): CatalogCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: CatalogCommand[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= CATALOG_COMMANDS_MAX) break;
    if (!isObj(entry)) continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!CATALOG_COMMAND_NAME_RE.test(name) || seen.has(name)) continue;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    if (!description || description.length > 120) continue;
    const cmd: CatalogCommand = { name, description };
    if (entry.usage !== undefined && entry.usage !== null) {
      if (typeof entry.usage !== 'string' || entry.usage.length > 120) continue;
      const usage = entry.usage.trim();
      if (usage) cmd.usage = usage;
    }
    seen.add(name);
    out.push(cmd);
  }
  return out;
}

/** Two spellings of a tag that differ only in case are the same tag. */
const tagKey = (tag: string) => tag.toLowerCase();

/** The optional `tags`: forgiving like `commands`, so a bad entry (or a bad list) never drops the app. */
export function parseCatalogTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, string>();
  for (const entry of raw) {
    if (out.size >= CATALOG_TAGS_MAX) break;
    if (typeof entry !== 'string') continue;
    const tag = entry.trim();
    if (!tag || tag.length > CATALOG_TAG_MAX_LENGTH || out.has(tagKey(tag))) continue;
    out.set(tagKey(tag), tag);
  }
  return [...out.values()];
}

type Tagged = Pick<CatalogApp, 'category' | 'tags'>;

/** An app's own tags, each once: the category, then `tags` as listed. */
function ownTags(app: Tagged): Map<string, string> {
  const out = new Map([[tagKey(app.category), app.category]]);
  for (const tag of app.tags ?? []) if (!out.has(tagKey(tag))) out.set(tagKey(tag), tag);
  return out;
}

/** How many of `apps` carry each tag (their category counts as one). */
export function tagPopularity(apps: readonly Tagged[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const app of apps) for (const key of ownTags(app).keys()) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/** An app's tags as shown: the category first, then the most popular in the catalog, ties alphabetically. */
export function appTags(app: Tagged, popularity: ReadonlyMap<string, number>): string[] {
  const [category, ...rest] = ownTags(app);
  const count = (key: string) => popularity.get(key) ?? 0;
  rest.sort(([a], [b]) => count(b) - count(a) || a.localeCompare(b, 'en'));
  return [category!, ...rest].map(([, tag]) => tag);
}

function parseApp(raw: unknown, path: string): CatalogApp {
  if (!isObj(raw)) throw new Invalid(`${path} must be an object`);
  const name = str(raw, 'name', path);
  if (!SERVICE_NAME_RE.test(name)) throw new Invalid(`${path}.name must match ^[a-z0-9][a-z0-9-]*$`);
  const author = raw.author;
  if (!isObj(author)) throw new Invalid(`${path}.author must be an object`);
  const app: CatalogApp = {
    id: str(raw, 'id', path),
    name,
    label: str(raw, 'label', path),
    version: str(raw, 'version', path),
    tagline: str(raw, 'tagline', path),
    description: str(raw, 'description', path),
    category: str(raw, 'category', path),
    author: { name: str(author, 'name', `${path}.author`) },
    license: str(raw, 'license', path),
    container: parseContainer(raw.container, `${path}.container`),
  };
  const authorUrl = optUrl(author, 'url', `${path}.author`);
  if (authorUrl) app.author.url = authorUrl;
  const optional = {
    repo_url: optUrl(raw, 'repo_url', path),
    docs_url: optUrl(raw, 'docs_url', path),
    icon_url: optUrl(raw, 'icon_url', path),
    min_voidable_ui: optVersion(raw, 'min_voidable_ui', path),
    min_scope_version: optVersion(raw, 'min_scope_version', path),
  };
  for (const [k, v] of Object.entries(optional)) {
    if (v !== undefined) (app as unknown as Obj)[k] = v;
  }
  const commands = parseCatalogCommands(raw.commands);
  if (commands.length) app.commands = commands;
  const tags = parseCatalogTags(raw.tags);
  if (tags.length) app.tags = tags;
  return app;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Characters that hide or reorder text. An emoji's variation selector is none. */
export const HIDDEN_TEXT = /(?!\uFE0F)[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** The most bytes that a workflow's bundle can have. */
export const BUNDLE_MAX_BYTES = 512 * 1024;
const PREVIEW_ASSETS_MAX = 8;

function digest(o: Obj, key: string, path: string): string {
  const v = str(o, key, path);
  if (!DIGEST.test(v)) throw new Invalid(`${path}.${key} must be "sha256:" and 64 lowercase hex characters`);
  return v;
}

/** An https URL, or a path on the catalog's host; without a user, query or fragment. */
function fileUrl(o: Obj, key: string, path: string): string {
  const v = str(o, key, path);
  const plain = !/[\s\\?#]/.test(v) && (/^\/(?!\/)/.test(v) || (/^https:\/\/[^/]/.test(v) && URL.canParse(v)));
  const { username, password } = plain ? new URL(v, 'https://catalog.invalid') : { username: 'x', password: '' };
  if (username || password) throw new Invalid(`${path}.${key} must be an https URL or a path that starts with "/"`);
  return v;
}

function visible(o: Obj, keys: readonly string[], path: string): void {
  for (const key of keys) {
    const v = o[key];
    if (typeof v === 'string' && HIDDEN_TEXT.test(key === 'description' ? v.replaceAll('\n', '') : v)) {
      throw new Invalid(`${path}.${key} must not contain invisible characters`);
    }
  }
}

function parsePreviewAssets(raw: unknown, path: string): CatalogPreviewAsset[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > PREVIEW_ASSETS_MAX) throw new Invalid(`${path} must be a list of at most ${PREVIEW_ASSETS_MAX}`);
  return raw.map((entry, i) => {
    const at = `${path}[${i}]`;
    if (!isObj(entry)) throw new Invalid(`${at} must be an object`);
    const media_type = str(entry, 'media_type', at);
    if (media_type !== 'image/png' && media_type !== 'image/webp') throw new Invalid(`${at}.media_type must be "image/png" or "image/webp"`);
    visible(entry, ['alt'], at);
    return { digest: digest(entry, 'digest', at), media_type, alt: optStr(entry, 'alt', at) ?? '', url: fileUrl(entry, 'url', at) };
  });
}

function parseWorkflow(raw: unknown, path: string): CatalogWorkflow {
  if (!isObj(raw)) throw new Invalid(`${path} must be an object`);
  const name = str(raw, 'name', path);
  if (!SERVICE_NAME_RE.test(name)) throw new Invalid(`${path}.name must match ^[a-z0-9][a-z0-9-]*$`);
  const author = raw.author;
  if (!isObj(author)) throw new Invalid(`${path}.author must be an object`);
  visible(raw, ['id', 'label', 'version', 'tagline', 'description', 'category', 'license'], path);
  visible(author, ['name'], `${path}.author`);
  const size = raw.bundle_size_bytes;
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > BUNDLE_MAX_BYTES) {
    throw new Invalid(`${path}.bundle_size_bytes must be an integer from 1 to ${BUNDLE_MAX_BYTES}`);
  }
  const workflow: CatalogWorkflow = {
    id: str(raw, 'id', path),
    name,
    label: str(raw, 'label', path),
    version: str(raw, 'version', path),
    tagline: str(raw, 'tagline', path),
    description: str(raw, 'description', path),
    category: str(raw, 'category', path),
    author: { name: str(author, 'name', `${path}.author`) },
    license: str(raw, 'license', path),
    bundle_digest: digest(raw, 'bundle_digest', path),
    bundle_size_bytes: size,
    bundle_url: fileUrl(raw, 'bundle_url', path),
    entry_digest: digest(raw, 'entry_digest', path),
  };
  const authorUrl = optUrl(author, 'url', `${path}.author`);
  if (authorUrl) workflow.author.url = authorUrl;
  const tags = parseCatalogTags(raw.tags).filter((tag) => !HIDDEN_TEXT.test(tag));
  const preview_assets = parsePreviewAssets(raw.preview_assets, `${path}.preview_assets`);
  const optional: Partial<CatalogWorkflow> = {
    repo_url: optUrl(raw, 'repo_url', path),
    docs_url: optUrl(raw, 'docs_url', path),
    icon_url: optUrl(raw, 'icon_url', path),
    min_flow_version: optVersion(raw, 'min_flow_version', path),
    security_scan: parseSecurityScan(raw.security_scan),
    tags: tags.length ? tags : undefined,
    preview_assets: preview_assets.length ? preview_assets : undefined,
  };
  return Object.assign(workflow, Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)));
}

/** The workflows that keep the contract, and why each of the others was left out. A catalog can have none. */
function parseWorkflows(raw: unknown): { workflows: CatalogWorkflow[]; workflowWarnings: string[] } {
  const workflows: CatalogWorkflow[] = [];
  const workflowWarnings: string[] = [];
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) workflowWarnings.push('workflows: must be a list');
  const ids = new Set<string>();
  (Array.isArray(raw) ? raw : []).forEach((entry, i) => {
    try {
      const workflow = parseWorkflow(entry, `workflows[${i}]`);
      if (ids.has(workflow.id)) throw new Invalid(`workflows[${i}].id "${workflow.id}" is used twice`);
      ids.add(workflow.id);
      workflows.push(workflow);
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      const label = isObj(entry) && typeof entry.name === 'string' ? ` (${entry.name})` : '';
      workflowWarnings.push(`workflows[${i}]${label}: ${e.message.replace(/^workflows\[\d+\]\.?/, '') || 'invalid'}`);
    }
  });
  return { workflows, workflowWarnings };
}

/** One workflow as the catalog's own API answers it (`GetCatalogWorkflowResponse`); null when it breaks the contract. */
export function parseWorkflowAnswer(raw: unknown): CatalogWorkflow | null {
  const listed = isObj(raw) && isObj(raw.workflow) ? raw.workflow : undefined;
  try {
    return listed ? parseWorkflow(listed.workflow, 'workflow') : null;
  } catch (e) {
    if (e instanceof Invalid) return null;
    throw e;
  }
}

/**
 * Checks an untrusted `catalog.json` against the v1 contract. Throws
 * {@link CatalogError} when the catalog itself is unusable (not JSON object,
 * wrong `schema_version`, no `apps` list); app entries that break the contract
 * (or repeat an `id` or `name`) are left out and reported in `warnings`.
 */
export function parseCatalog(raw: unknown): ParsedCatalog {
  if (!isObj(raw)) throw new CatalogError('The catalog is not a JSON object.');
  if (raw.schema_version !== 1) {
    throw new CatalogError(
      `Unsupported catalog schema_version ${JSON.stringify(raw.schema_version ?? null)}: this version of WorkFort reads version 1.`,
    );
  }
  if (typeof raw.updated_at !== 'string' || Number.isNaN(Date.parse(raw.updated_at))) {
    throw new CatalogError('The catalog has no valid updated_at timestamp.');
  }
  if (!Array.isArray(raw.apps)) throw new CatalogError('The catalog has no apps list.');

  const apps: CatalogApp[] = [];
  const warnings: string[] = [];
  const skipped: ParsedCatalog['skipped'] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  raw.apps.forEach((entry, i) => {
    const label = isObj(entry) && typeof entry.name === 'string' ? ` (${entry.name})` : '';
    try {
      const app = parseApp(entry, `apps[${i}]`);
      if (ids.has(app.id)) throw new Invalid(`apps[${i}].id "${app.id}" is used twice`);
      if (names.has(app.name)) throw new Invalid(`apps[${i}].name "${app.name}" is used twice`);
      ids.add(app.id);
      names.add(app.name);
      apps.push(app);
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      const text = (key: string) => (isObj(entry) && typeof entry[key] === 'string' ? (entry[key] as string) : undefined);
      skipped.push({ id: text('id'), name: text('name') });
      warnings.push(`apps[${i}]${label}: ${e.message.replace(/^apps\[\d+\]\.?/, '') || 'invalid'}`);
    }
  });
  const { workflows, workflowWarnings } = parseWorkflows(raw.workflows);
  return { catalog: { schema_version: 1, updated_at: raw.updated_at, apps, workflows }, warnings, skipped, workflowWarnings };
}

// --- Versions ---

/** `[major, minor, patch, prerelease?]` of a semver-ish version (`v0.37.0`, `0.37.0-rc.1`, `v0.33.0-5-gabc`). */
export function parseVersion(v: string): [number, number, number, string | null] | null {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0), m[4] ?? null];
}

/**
 * Compares two versions: negative when `a < b`, 0 when equal, positive when
 * `a > b`, `null` when either does not parse. A prerelease is lower than its
 * release, except a `git describe` suffix (`-5-gabc123`), which is later.
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] as number) - (pb[i] as number);
    if (d !== 0) return d;
  }
  const rank = (pre: string | null) => (pre === null ? 0 : /^\d+-g[0-9a-f]+$/.test(pre) ? 1 : -1);
  return rank(pa[3]) - rank(pb[3]);
}

export interface CompatibilityIssue {
  kind: 'scope' | 'voidable-ui';
  required: string;
  current: string;
}

/**
 * What an app needs that this Scope build lacks. An unknown current version
 * (`dev` builds) never blocks.
 */
export function compatibilityIssues(
  app: Pick<CatalogApp, 'min_scope_version' | 'min_voidable_ui'>,
  current: { scope: string; voidableUi?: string },
): CompatibilityIssue[] {
  const issues: CompatibilityIssue[] = [];
  const check = (kind: CompatibilityIssue['kind'], required: string | undefined, have: string | undefined) => {
    if (!required || !have) return;
    const cmp = compareVersions(have, required);
    if (cmp !== null && cmp < 0) issues.push({ kind, required, current: have });
  };
  check('scope', app.min_scope_version, current.scope);
  check('voidable-ui', app.min_voidable_ui, current.voidableUi);
  return issues;
}

/** A sentence explaining a {@link CompatibilityIssue}. */
export function compatibilityIssueText(issue: CompatibilityIssue): string {
  return issue.kind === 'scope'
    ? `Needs WorkFort ${issue.required} or later (this is ${issue.current}). Upgrade WorkFort to use it.`
    : 'Needs a newer version of WorkFort. Upgrade WorkFort to use it.';
}

// --- Fetching ---

/** The catalog could not be fetched or read; `message` is shown as-is. */
export class CatalogFetchError extends Error {
  constructor(
    message: string,
    readonly kind: 'offline' | 'http' | 'parse' | 'invalid',
  ) {
    super(message);
    this.name = 'CatalogFetchError';
  }
}

/** Fetches and checks the catalog at `url` from the browser. */
export async function fetchCatalog(url: string, fetchImpl: typeof fetch = fetch): Promise<ParsedCatalog> {
  if (!isHttpUrl(url)) throw new CatalogFetchError('The catalog URL must start with https:// or http://.', 'invalid');
  let res: Response;
  try {
    res = await fetchImpl(url, { cache: 'no-cache', credentials: 'omit', headers: { accept: 'application/json' } });
  } catch {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    throw new CatalogFetchError(
      offline
        ? 'You appear to be offline. Connect to the internet to browse the catalog.'
        : `Could not reach ${url}. Check the address, your connection, or whether the host allows cross-origin requests.`,
      'offline',
    );
  }
  if (!res.ok) throw new CatalogFetchError(`The catalog server answered ${res.status}.`, 'http');
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new CatalogFetchError('The catalog is not valid JSON.', 'parse');
  }
  try {
    return parseCatalog(json);
  } catch (e) {
    if (e instanceof CatalogError) throw new CatalogFetchError(e.message, 'invalid');
    throw e;
  }
}
