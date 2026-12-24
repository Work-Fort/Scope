/**
 * Arcade's data: the promoted web bundles of a fort, read from the service that
 * advertises the web bundle contract (`workfort.combine.v1`, Combine).
 *
 * Everything a player sees comes from this one list. Players can't read teams
 * or projects in Hive, so nothing here calls it: the server applies access, the
 * text search and the team filter before paging.
 */
import { create, type JsonValue } from '@bufbuild/protobuf';
import {
  fromWireJson,
  GetWebBundleVisibilityResponseSchema,
  ListPromotedWebBundlesRequestSchema,
  ListPromotedWebBundlesResponseSchema,
  ListWebBundleBuildsResponseSchema,
  SetWebBundleVisibilityRequestSchema,
  SetWebBundleVisibilityResponseSchema,
  toWireJson,
  WebBundleChannelKind,
  WebBundleErrorSchema,
  WebBundlePromotionSchema,
  type ListPromotedWebBundlesResponse,
  type ListWebBundleBuildsResponse,
  type PromotedWebBundle,
  type WebBundleBuild,
  type WebBundlePromotion,
  type WebBundleVisibility,
} from '@workfort/proto';
import type { ServiceInfo } from './api';
import { capabilityBase } from './capability-base';
import { stripNulls } from './wire';
import { services } from '../stores/services';

/** Name of the web bundle contract in a service's `capabilities`. */
export const WEB_BUNDLE_CAPABILITY = 'workfort.combine.v1.web-bundle';
/** Where the contract is served when `capability_base_paths` doesn't say. */
export const DEFAULT_WEB_BUNDLE_BASE = '/api/v1/bundles';
/** The channel players see. One channel per request, so a game is listed once. */
export const ARCADE_CHANNEL = 'live';
export const ARCADE_PAGE_SIZE = 24;
export const BUILDS_PAGE_SIZE = 25;
/** The most Combine returns at once, and how many such pages a search reads. */
const MAX_PAGE_SIZE = 500;
const MAX_PAGES = 20;

/** The fort-wide service that serves web bundles (never a project's own), or undefined when the fort has none. */
export const arcadeService = (): ServiceInfo | undefined =>
  services().find((s) => s.enabled && !s.project_id && s.capabilities?.includes(WEB_BUNDLE_CAPABILITY));

/** URL prefix of the contract through Scope, or null when its base path is unsafe. */
export const arcadeBase = (fort: string, svc: ServiceInfo | undefined): string | null =>
  capabilityBase(fort, svc, WEB_BUNDLE_CAPABILITY, DEFAULT_WEB_BUNDLE_BASE);

/** A refused or failed list request. */
export class ArcadeError extends Error {
  constructor(
    readonly status: number,
    /** `WebBundleError.code`, empty when the answer had none. */
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ArcadeError';
  }

  get noAccess(): boolean {
    return this.status === 401 || this.status === 403;
  }

  /** The service has no promoted list, for example a Combine older than it. */
  get notServed(): boolean {
    return this.status === 404;
  }
}

export interface ArcadeQuery {
  /** Matches the title or the owning team's display name. */
  text?: string;
  /** Only games of this Hive team. */
  teamId?: string;
  pageToken?: string;
}

/** Asks Combine; throws an {@link ArcadeError} for every answer but a 2xx. */
async function ask(url: string, signal?: AbortSignal, body?: unknown): Promise<JsonValue> {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let code = '';
    let message = '';
    try {
      ({ code, message } = fromWireJson(WebBundleErrorSchema, stripNulls(await res.json())));
    } catch {
      // Not a WebBundleError (for example a proxy's plain-text answer).
    }
    throw new ArcadeError(res.status, code, message || `The fort answered with an error (${res.status}).`);
  }
  return stripNulls(await res.json());
}

/** One page of the games the caller may see. */
export async function listArcadeGames(
  base: string,
  query: ArcadeQuery,
  signal?: AbortSignal,
): Promise<ListPromotedWebBundlesResponse> {
  const body = create(ListPromotedWebBundlesRequestSchema, {
    // Explicit: an empty project set means none, never all.
    allProjects: true,
    titleQuery: query.text?.trim() ?? '',
    teamIds: query.teamId ? [query.teamId] : [],
    channel: ARCADE_CHANNEL,
    pageSize: ARCADE_PAGE_SIZE,
    pageToken: query.pageToken ?? '',
  });
  const answer = await ask(`${base}/promoted`, signal, toWireJson(ListPromotedWebBundlesRequestSchema, body));
  return fromWireJson(ListPromotedWebBundlesResponseSchema, answer);
}

/** One game: a web app of a Hive project. */
export interface AppRef {
  projectId: string;
  appId: string;
}

const appPath = (app: AppRef) => `${encodeURIComponent(app.projectId)}/${encodeURIComponent(app.appId)}`;

/** What is live of one game, one entry per channel the caller may see. */
export async function listAppChannels(base: string, app: AppRef, signal?: AbortSignal): Promise<PromotedWebBundle[]> {
  const found: PromotedWebBundle[] = [];
  let pageToken = '';
  for (let n = 0; n < MAX_PAGES; n++) {
    const body = create(ListPromotedWebBundlesRequestSchema, { projectIds: [app.projectId], pageSize: MAX_PAGE_SIZE, pageToken });
    const page = fromWireJson(
      ListPromotedWebBundlesResponseSchema,
      await ask(`${base}/promoted`, signal, toWireJson(ListPromotedWebBundlesRequestSchema, body)),
    );
    found.push(...page.bundles.filter((b) => b.promotion?.projectId === app.projectId && b.promotion.appId === app.appId));
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  return found;
}

/** One page of a game's builds, newest first. Refused (403, 404) for everyone who may not see them. */
export async function listBuilds(
  base: string,
  app: AppRef,
  pageToken = '',
  signal?: AbortSignal,
  pageSize = BUILDS_PAGE_SIZE,
): Promise<ListWebBundleBuildsResponse> {
  const query = new URLSearchParams({ page_size: String(pageSize), ...(pageToken ? { page_token: pageToken } : {}) });
  return fromWireJson(ListWebBundleBuildsResponseSchema, await ask(`${base}/builds/${appPath(app)}?${query}`, signal));
}

/** Two commits can share a digest, so a build is named by both. */
export const buildKey = (b: { sourceSha: string; digest: string }): string => `${b.sourceSha}@${b.digest}`;

/** The builds named by `keys` ({@link buildKey}), wherever they are in the history. Missing ones were cleaned up. */
export async function findBuilds(
  base: string,
  app: AppRef,
  keys: string[],
  signal?: AbortSignal,
): Promise<Map<string, WebBundleBuild>> {
  const wanted = new Set(keys);
  const found = new Map<string, WebBundleBuild>();
  let pageToken = '';
  for (let n = 0; n < MAX_PAGES && found.size < wanted.size; n++) {
    const page = await listBuilds(base, app, pageToken, signal, MAX_PAGE_SIZE);
    for (const b of page.builds) {
      const key = b.receipt && buildKey(b.receipt);
      if (key && wanted.has(key) && !found.has(key)) found.set(key, b);
    }
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  return found;
}

/** What is live on a channel now, or null when nothing was ever promoted on it. */
export async function getPromotion(
  base: string,
  app: AppRef,
  channel: string,
  signal?: AbortSignal,
): Promise<WebBundlePromotion | null> {
  try {
    const answer = await ask(`${base}/promotions/${appPath(app)}/${encodeURIComponent(channel)}`, signal);
    return fromWireJson(WebBundlePromotionSchema, answer);
  } catch (e) {
    // Every other 404 can also mean "no access".
    if (e instanceof ArcadeError && e.status === 404 && e.code === 'not_promoted') return null;
    throw e;
  }
}

export type Visibility = 'team' | 'signed_in';
/** An empty or unknown value means "team", never wider access. */
export const visibilityOf = (v: { visibility: string } | undefined): Visibility =>
  v?.visibility === 'signed_in' ? 'signed_in' : 'team';

/**
 * Whether a channel is for the app's users. Never guessed from its name: a
 * missing or unknown kind (an older Combine sends none) means a test channel.
 */
export const isRelease = (c: { kind: WebBundleChannelKind } | undefined): boolean =>
  c?.kind === WebBundleChannelKind.RELEASE;

export async function getVisibility(
  base: string,
  app: AppRef,
  channel: string,
  signal?: AbortSignal,
): Promise<WebBundleVisibility | undefined> {
  const answer = await ask(`${base}/visibility/${appPath(app)}/${encodeURIComponent(channel)}`, signal);
  return fromWireJson(GetWebBundleVisibilityResponseSchema, answer).visibility;
}

/**
 * Changes who can play a channel and, with `kind`, what the channel is for.
 * Without `kind` the channel keeps its kind. A test channel is always team-only,
 * so turning an open channel into one closes it in the same request.
 */
export async function setVisibility(
  base: string,
  app: AppRef,
  channel: string,
  visibility: Visibility,
  kind = WebBundleChannelKind.UNSPECIFIED,
): Promise<WebBundleVisibility | undefined> {
  const body = create(SetWebBundleVisibilityRequestSchema, {
    ...app,
    channel,
    visibility: kind === WebBundleChannelKind.TEST ? 'team' : visibility,
    kind,
  });
  const answer = await ask(`${base}/visibility`, undefined, toWireJson(SetWebBundleVisibilityRequestSchema, body));
  return fromWireJson(SetWebBundleVisibilityResponseSchema, answer).visibility;
}

/**
 * Address of a game's cover, or undefined when the build has none:
 * `covers/{project_id}/{app_id}/{digest}`.
 */
export function coverUrl(base: string, game: PromotedWebBundle): string | undefined {
  const p = game.promotion;
  if (!game.launch?.cover || !p?.projectId || !p.appId || !p.digest) return undefined;
  return `${base}/covers/${[p.projectId, p.appId, p.digest].map(encodeURIComponent).join('/')}`;
}
