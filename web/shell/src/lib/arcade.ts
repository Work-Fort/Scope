/**
 * Arcade's data: the promoted web bundles of a fort, read from the service that
 * advertises the web bundle contract (`workfort.combine.v1`, Combine).
 *
 * Everything a player sees comes from this one list. Players can't read teams
 * or projects in Hive, so nothing here calls it: the server applies access, the
 * text search and the team filter before paging.
 */
import { create } from '@bufbuild/protobuf';
import {
  fromWireJson,
  ListPromotedWebBundlesRequestSchema,
  ListPromotedWebBundlesResponseSchema,
  toWireJson,
  WebBundleErrorSchema,
  type ListPromotedWebBundlesResponse,
  type PromotedWebBundle,
} from '@workfort/proto';
import type { ServiceInfo } from './api';
import { joinUnder } from './command-manifests';
import { stripNulls } from './wire';
import { services } from '../stores/services';

/** Name of the web bundle contract in a service's `capabilities`. */
export const WEB_BUNDLE_CAPABILITY = 'workfort.combine.v1.web-bundle';
/** Where the contract is served when `capability_base_paths` doesn't say. */
export const DEFAULT_WEB_BUNDLE_BASE = '/api/v1/bundles';
/** The channel players see. One channel per request, so a game is listed once. */
export const ARCADE_CHANNEL = 'live';
export const ARCADE_PAGE_SIZE = 24;

/** The service that serves web bundles, or undefined when the fort has none. */
export const arcadeService = (): ServiceInfo | undefined =>
  services().find((s) => s.enabled && s.capabilities?.includes(WEB_BUNDLE_CAPABILITY));

/** URL prefix of the contract through Scope, or null when its base path is unsafe. */
export function arcadeBase(fort: string, svc: ServiceInfo | undefined): string | null {
  if (!svc) return null;
  const path = svc.capability_base_paths?.[WEB_BUNDLE_CAPABILITY] ?? DEFAULT_WEB_BUNDLE_BASE;
  if (/[?#]/.test(path) || path.endsWith('/')) return null;
  return joinUnder(`/forts/${encodeURIComponent(fort)}/api/${encodeURIComponent(svc.name)}`, path);
}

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
  const res = await fetch(`${base}/promoted`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(toWireJson(ListPromotedWebBundlesRequestSchema, body)),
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
  return fromWireJson(ListPromotedWebBundlesResponseSchema, stripNulls(await res.json()));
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
