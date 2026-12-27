// SPDX-License-Identifier: Apache-2.0
/**
 * Hardware-key ceremonies (`workfort.flow.v1` `ceremony.proto`): reading one from
 * Flow, and opening its page on the origin that Pylon has registered for it.
 *
 * The page runs outside Scope: in its own tab, the system browser or an Android
 * Custom Tab. Nothing the hardware key produces ever reaches this page, where the
 * services' interfaces run too. What Flow answers is the only word on the state;
 * coming back from the browser proves nothing.
 */
import {
  CeremonyErrorCode, CeremonyHandoffSchema, CeremonyRequestSchema, CeremonyState, ListCeremonyOriginsResponseSchema,
  type CeremonyHandoff, type CeremonyOrigin, type CeremonyRequest,
} from '@workfort/proto';
import { follow, openTab } from './app-launch';
import { isTauri, openInSystemBrowser } from './mobile';
import { decodeWire } from './wire';

const TIMEOUT_MS = 20_000;
const PAGE = '/.well-known/workfort/ceremony/';

/** Why Scope itself stopped, before or instead of the ceremony. */
export type RefusalCode =
  | 'unreachable' | 'signed_out' | 'not_found' | 'not_served' | 'unreadable'
  | 'mismatch' | 'stale_registration' | 'unsafe_origin' | 'not_pending'
  | 'prf_unsupported' | 'tab_blocked' | 'browser_failed';

export class CeremonyRefusal extends Error {
  constructor(readonly code: RefusalCode) {
    super(`Ceremony refused: ${code}`);
    this.name = 'CeremonyRefusal';
  }
}

export const isCeremonyId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id);

export const isFinal = (state: CeremonyState): boolean =>
  state !== CeremonyState.UNSPECIFIED && state !== CeremonyState.PENDING && state !== CeremonyState.IN_PROGRESS;

/** The ceremony in a route such as `/ceremonies/cer_1`, with or without its fort. */
export function ceremonyInRoute(route: string): string | null {
  const id = /^(?:\/forts\/[^/?#]+)?\/ceremonies\/([^/?#]+)\/?$/.exec(route.trim())?.[1];
  return isCeremonyId(id) ? id : null;
}

/** Decodes a `CeremonyHandoff` that a service's interface passed on; throws on any other value. */
export function decodeHandoff(raw: unknown): CeremonyHandoff {
  const handoff = decodeWire(CeremonyHandoffSchema, raw);
  if (!isCeremonyId(handoff.transactionId)) throw new CeremonyRefusal('mismatch');
  return handoff;
}

async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const limit = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
  } catch {
    throw new CeremonyRefusal('unreachable');
  }
  if (res.status === 401) throw new CeremonyRefusal('signed_out');
  if (res.status === 403 || res.status === 404) throw new CeremonyRefusal('not_found');
  if (!res.ok) throw new CeremonyRefusal('unreachable');
  return res.json().catch(() => null);
}

function decoded<T>(decode: () => T): T {
  try {
    return decode();
  } catch {
    throw new CeremonyRefusal('unreadable');
  }
}

/** Reads a ceremony from Flow and checks that the answer is about that one. */
export async function getCeremony(fort: string, id: string, signal?: AbortSignal): Promise<CeremonyRequest> {
  if (!isCeremonyId(id)) throw new CeremonyRefusal('not_found');
  const raw = await getJson(`/forts/${encodeURIComponent(fort)}/api/flow/v1/ceremonies/${id}`, signal);
  const request = decoded(() => decodeWire(CeremonyRequestSchema, raw));
  if (request.binding?.requestId !== id || request.state === CeremonyState.UNSPECIFIED) throw new CeremonyRefusal('unreadable');
  return request;
}

/** What Pylon has registered at this moment. Never keep it: it is read again for every launch. */
async function getOrigins(fort: string): Promise<CeremonyOrigin[]> {
  const raw = await getJson(`/forts/${encodeURIComponent(fort)}/api/ceremony-origins`).catch((e) => {
    throw e instanceof CeremonyRefusal && e.code === 'not_found' ? new CeremonyRefusal('not_served') : e;
  });
  return decoded(() => decodeWire(ListCeremonyOriginsResponseSchema, raw)).ceremonyOrigins;
}

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Host names in `urls`; what isn't an address is skipped. */
export const hostsOf = (urls: Iterable<string | null | undefined>): Set<string> =>
  new Set([...urls].flatMap((u) => (u && URL.canParse(u) ? [new URL(u).hostname] : [])));

/**
 * The page of a ceremony. `sharedHosts` are the hosts of Scope and of the fort's
 * services: a ceremony there wouldn't be isolated, on whatever port, because
 * cookies ignore ports. Throws a {@link CeremonyRefusal}.
 */
export function ceremonyUrl(
  request: CeremonyRequest, origins: readonly CeremonyOrigin[], sharedHosts: ReadonlySet<string>, expected?: CeremonyHandoff,
): string {
  const { binding, handoff } = request;
  if (request.state !== CeremonyState.PENDING) throw new CeremonyRefusal('not_pending');
  const same = (h: CeremonyHandoff | undefined) =>
    !!binding && !!h && isCeremonyId(h.transactionId) && h.transactionId === binding.requestId &&
    h.ceremonyOriginId === binding.ceremonyOriginId &&
    h.ceremonyRegistrationRevision === binding.ceremonyRegistrationRevision;
  if (!handoff || !same(handoff) || (expected && !same(expected))) throw new CeremonyRefusal('mismatch');

  const matches = origins.filter((o) => o.id === handoff.ceremonyOriginId);
  const [entry] = matches;
  if (matches.length !== 1 || !entry || entry.revision < 1n || entry.revision !== handoff.ceremonyRegistrationRevision) {
    throw new CeremonyRefusal('stale_registration');
  }
  const url = URL.canParse(entry.origin) ? new URL(entry.origin) : null;
  if (
    !url || url.protocol !== 'https:' || url.origin !== entry.origin || !HOST.test(url.hostname) ||
    entry.rpId !== url.hostname || sharedHosts.has(url.hostname)
  ) {
    throw new CeremonyRefusal('unsafe_origin');
  }
  return `${url.origin}${PAGE}${handoff.transactionId}`;
}

/**
 * Whether this browser says that it can't do what the ceremony needs. Only asked on
 * the web: the apps open another browser, about which this page knows nothing. A
 * browser that doesn't say is found out by the ceremony's page, which refuses too.
 */
async function lacksPrf(): Promise<boolean> {
  if (!window.isSecureContext) return false;
  if (typeof PublicKeyCredential === 'undefined') return true;
  const ask = (PublicKeyCredential as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities;
  const can = await ask?.call(PublicKeyCredential).catch(() => undefined);
  return can?.['extension:prf'] === false;
}

/**
 * Opens a ceremony's page. Call it directly from the click: browsers allow a new
 * tab only then. Reads both the ceremony and the registration again first.
 */
export async function launchCeremony(
  fort: string, id: string, sharedHosts: () => ReadonlySet<string>, expected?: CeremonyHandoff,
): Promise<void> {
  let tab: Window | null = null;
  if (!isTauri()) {
    try {
      tab = openTab('hardware key check');
    } catch {
      throw new CeremonyRefusal('tab_blocked');
    }
  }
  try {
    if (tab && (await lacksPrf())) throw new CeremonyRefusal('prf_unsupported');
    const [request, origins] = await Promise.all([getCeremony(fort, id), getOrigins(fort)]);
    const url = ceremonyUrl(request, origins, sharedHosts(), expected);
    if (tab) {
      // Closed by the user meanwhile: they changed their mind.
      if (!tab.closed) follow(tab, url);
    } else if (window.WorkFortAndroid) {
      window.WorkFortAndroid.openCustomTab(url);
    } else {
      await openInSystemBrowser(url).catch(() => {
        throw new CeremonyRefusal('browser_failed');
      });
    }
  } catch (e) {
    tab?.close();
    throw e;
  }
}

const REFUSALS: Record<RefusalCode, string> = {
  unreachable: 'The fort can’t be reached. Check your connection and try again.',
  signed_out: 'You are signed out of this fort. Sign in and try again.',
  not_found: 'This request doesn’t exist, or it isn’t yours to confirm.',
  not_served: 'This fort isn’t set up for hardware key checks.',
  unreadable: 'The fort sent an answer that can’t be read.',
  mismatch: 'This request doesn’t match what the fort has on record, so it wasn’t opened.',
  stale_registration: 'The address for hardware key checks has changed since this request was made. Ask for a new request.',
  unsafe_origin: 'The address registered for hardware key checks isn’t safe to use, so it wasn’t opened. Tell your fort’s administrator.',
  not_pending: 'This request is no longer waiting for your key.',
  prf_unsupported: 'This browser can’t do the check that this request needs (WebAuthn PRF). Use another browser or device.',
  tab_blocked: 'The browser blocked the new tab. Allow pop-ups for this page and try again.',
  browser_failed: 'The system browser couldn’t be opened.',
};

export const refusalText = (e: unknown): string =>
  e instanceof CeremonyRefusal ? REFUSALS[e.code] : 'Something went wrong. Try again.';

const NOTHING = 'Nothing was installed.';
const ERRORS: Partial<Record<CeremonyErrorCode, string>> = {
  [CeremonyErrorCode.PRF_UNSUPPORTED]: `The browser or the hardware key lacks a feature that this check needs (WebAuthn PRF). ${NOTHING} Use another browser or key.`,
  // Browsers report a cancellation, a timeout and often a wrong key the same way.
  [CeremonyErrorCode.CANCELLED]: `The check was cancelled, ran out of time or didn’t accept the key. ${NOTHING}`,
  [CeremonyErrorCode.WRONG_KEY]: `That was a different hardware key than the one registered. ${NOTHING}`,
  [CeremonyErrorCode.EXPIRED]: `The time to confirm ran out. ${NOTHING}`,
  [CeremonyErrorCode.BINDING_MISMATCH]: `What was confirmed didn’t match this request. ${NOTHING}`,
  [CeremonyErrorCode.ORIGIN_MISMATCH]: `The check ran on an address that isn’t registered for it. ${NOTHING}`,
  [CeremonyErrorCode.REPLAY_REJECTED]: 'An answer that was already used was sent again and refused.',
  [CeremonyErrorCode.RECIPIENT_UNREADY]: `The recipient can’t take this now. ${NOTHING}`,
  [CeremonyErrorCode.CLAIM_CONFLICT]: 'Another check for this request was faster.',
  [CeremonyErrorCode.STALE_REGISTRATION]: `The registration changed after this request was made. ${NOTHING}`,
  [CeremonyErrorCode.UNAUTHORIZED_SERVICE]: 'The service that answered isn’t allowed to carry this out.',
  [CeremonyErrorCode.UNAUTHORIZED_OPERATOR]: 'The person who confirmed isn’t the one this request is for.',
  [CeremonyErrorCode.DELIVERY_FAILED]: `Delivery failed. ${NOTHING}`,
  [CeremonyErrorCode.UNKNOWN_OUTCOME]: 'Nobody can tell whether it was installed. Check the recipient before you ask for a new request.',
};

/** Why a ceremony ended without success, in words. */
export const errorText = (code: CeremonyErrorCode): string => ERRORS[code] ?? 'It failed for an unknown reason.';
