// SPDX-License-Identifier: Apache-2.0
/**
 * `workfort.policy.v1` over REST, through Scope's proxy, for any service that
 * advertises it; and Hive's bundles and team directory.
 */
import { clone, create, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import {
  BundleAssignmentSchema, BundleSchema, fromWireJson, GetBundleResponseSchema, GetPolicyResponseSchema, GetPolicyRevisionResponseSchema,
  ListBundlesResponseSchema, ListCapabilitiesResponseSchema, ListPolicyRevisionsResponseSchema, PolicyDraftSchema,
  PolicySchema, ReplacePolicyRequestSchema, ReplacePolicyResponseSchema, RollbackPolicyRequestSchema,
  RollbackPolicyResponseSchema, TeamDirectorySchema, toWireJson, ValidatePolicyRequestSchema, ValidatePolicyResponseSchema,
  type Bundle, type BundleAssignment, type GetBundleResponse, type GetPolicyResponse, type ListBundlesResponse, type ListCapabilitiesResponse,
  type ListPolicyRevisionsResponse, type Policy, type PolicySnapshot, type ReplacePolicyResponse,
  type RollbackPolicyResponse, type TeamDirectory, type ValidationReport,
} from '@workfort/proto';
import type { ServiceInfo } from '../lib/api';
import { capabilityBase } from '../lib/capability-base';
import { stripNulls } from '../lib/wire';

export const POLICY_CAPABILITY = 'workfort.policy.v1';
/** The most that services return at once. */
export const REVISIONS_PAGE = 200;

export const servesPolicy = (s: ServiceInfo) => !!s.capabilities?.includes(POLICY_CAPABILITY);
/** Null when the service doesn't say where it serves the contract, which it must. */
export const policyBase = (fort: string, svc: ServiceInfo | undefined) => capabilityBase(fort, svc, POLICY_CAPABILITY);

/** Hive serves the bundles and the directory. It may not advertise the whole contract. */
const HIVE = 'hive';
const hiveRoot = (fort: string) => `/forts/${encodeURIComponent(fort)}/api/${HIVE}/v1`;

export class AccessError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'AccessError';
  }
  get noAccess() { return this.status === 401 || this.status === 403; }
  /** Someone else saved in the meantime. */
  get conflict() { return this.status === 409; }
  /** The service doesn't have this route. */
  get notServed() { return this.status === 404 || this.status === 405 || this.status === 501; }
}

async function request(method: string, url: string, body?: unknown, signal?: AbortSignal, ifMatch?: string): Promise<Response> {
  try {
    return await fetch(url, {
      method,
      signal,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(ifMatch ? { 'if-match': ifMatch } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new AccessError(0, 'Could not reach the fort.');
  }
}
/** Each service has its own error format; most have one of these fields. */
async function failure(res: Response): Promise<AccessError> {
  let message = '';
  try {
    const body = await res.json();
    message = [body?.detail, body?.message, body?.error].find((m) => typeof m === 'string' && m) ?? '';
  } catch {
    // Not JSON, for example a proxy's own answer.
  }
  return new AccessError(res.status, message || `The fort answered with an error (${res.status}).`);
}
async function call<S extends DescMessage>(
  schema: S, method: string, url: string, body?: unknown, options: { signal?: AbortSignal; also?: number } = {},
): Promise<MessageShape<S>> {
  const res = await request(method, url, body, options.signal);
  if (!res.ok && res.status !== options.also) throw await failure(res);
  try {
    return fromWireJson(schema, stripNulls(await res.json()));
  } catch {
    throw new AccessError(res.status, 'The fort sent an answer that Scope can’t read.');
  }
}

export const getCapabilities = (base: string, signal?: AbortSignal): Promise<ListCapabilitiesResponse> =>
  call(ListCapabilitiesResponseSchema, 'GET', `${base}/capabilities`, undefined, { signal });
export const getPolicy = (base: string, signal?: AbortSignal): Promise<GetPolicyResponse> =>
  call(GetPolicyResponseSchema, 'GET', base, undefined, { signal });
export const getBundles = (fort: string, signal?: AbortSignal): Promise<ListBundlesResponse> =>
  call(ListBundlesResponseSchema, 'GET', `${hiveRoot(fort)}/policy/shared/bundles`, undefined, { signal });
export const getDirectory = (fort: string, signal?: AbortSignal): Promise<TeamDirectory> =>
  call(TeamDirectorySchema, 'GET', `${hiveRoot(fort)}/directory/teams`, undefined, { signal });

export const listRevisions = (base: string, before?: bigint): Promise<ListPolicyRevisionsResponse> =>
  call(ListPolicyRevisionsResponseSchema, 'GET', `${base}/revisions?limit=${REVISIONS_PAGE}${before ? `&before=${before}` : ''}`);
export const getRevision = async (base: string, revision: bigint): Promise<PolicySnapshot | undefined> =>
  (await call(GetPolicyRevisionResponseSchema, 'GET', `${base}/revisions/${revision}`)).snapshot;

/** Other settings are read-only here; the service keeps its own, whatever a draft says. */
const draftOf = (policy: Policy) => {
  const value = clone(PolicySchema, policy);
  value.serviceSettings = undefined;
  return create(PolicyDraftSchema, { source: { case: 'policy', value } });
};
/** Revision 0 is a policy that was never saved, so there is nothing to base on. */
const baseRevision = (revision: bigint | undefined) => revision || undefined;

export async function validatePolicy(base: string, policy: Policy): Promise<ValidationReport | undefined> {
  const body = create(ValidatePolicyRequestSchema, { draft: draftOf(policy) });
  return (await call(
    ValidatePolicyResponseSchema, 'POST', `${base}/validate`, toWireJson(ValidatePolicyRequestSchema, body),
  )).report;
}
export interface Writing {
  /** Some services serve only the reading part, and still say that the caller may replace the policy. */
  saves: boolean;
  /** Whether it takes Hive's bundles, as far as validating tells. Undefined when that wasn't asked or isn't known. */
  takesBundles?: boolean;
}
/**
 * What the service can save. Validating never saves, and comes with saving.
 *
 * `probe` is for an older service whose capabilities don't say whether it takes
 * bundles: the draft then assigns each of these to a made-up name. Only a service
 * that refuses every one doesn't take them: a new bundle may not have reached it yet.
 */
export async function askWriting(base: string, policy: Policy, probe: Bundle[] = []): Promise<Writing> {
  const first = policy.bundleAssignments.length;
  const draft = clone(PolicySchema, policy);
  draft.bundleAssignments.push(...probe.map((b) => create(BundleAssignmentSchema, { bundle: b.name, principals: ['scope-check'] })));
  try {
    const issues = (await validatePolicy(base, draft))?.issues ?? [];
    const refused = (at: number) => issues.some((i) => (
      i.severity === 'error' && i.code === 'unknown_bundle' && i.path.startsWith(`bundle_assignments[${at}]`)));
    return { saves: true, takesBundles: probe.length ? probe.some((_, i) => !refused(first + i)) : undefined };
  } catch (e) {
    if (e instanceof AccessError && e.notServed) return { saves: false };
    throw e;
  }
}
/** A draft that doesn't pass (422) is an answer too: `saved` is false and `report` says why. */
export function replacePolicy(base: string, policy: Policy, revision: bigint | undefined, note: string): Promise<ReplacePolicyResponse> {
  const body = create(ReplacePolicyRequestSchema, { draft: draftOf(policy), baseRevision: baseRevision(revision), note });
  return call(ReplacePolicyResponseSchema, 'PUT', base, toWireJson(ReplacePolicyRequestSchema, body), { also: 422 });
}
export function rollbackPolicy(base: string, to: bigint, revision: bigint | undefined, note: string): Promise<RollbackPolicyResponse> {
  const body = create(RollbackPolicyRequestSchema, { revision: to, baseRevision: baseRevision(revision), note });
  return call(RollbackPolicyResponseSchema, 'POST', `${base}/rollback`, toWireJson(RollbackPolicyRequestSchema, body), { also: 422 });
}

// --- Bundles, in Hive -------------------------------------------------------

/**
 * One bundle, with whether the caller may change it. The generated type of the
 * listing doesn't have that. Hive leaves it out when it is false.
 */
export const getBundle = (fort: string, name: string, signal?: AbortSignal): Promise<GetBundleResponse> =>
  call(GetBundleResponseSchema, 'GET', `${hiveRoot(fort)}/policy/bundles/${encodeURIComponent(name)}`, undefined, { signal });

/** Answers with the `ETag` of the bundles, if Hive sent one. With `tag`, Hive refuses (409) a write once they have another. */
async function send(method: string, url: string, body?: unknown, tag?: string): Promise<string | undefined> {
  const res = await request(method, url, body, undefined, tag);
  if (!res.ok) throw await failure(res);
  return res.headers.get('etag') ?? undefined;
}
/**
 * One tag covers all bundles and assignments. The shared listing that
 * `getBundles` reads has none, so it comes from Hive's own listing.
 * Undefined before Hive v0.98.0, which doesn't check.
 */
export const getBundlesTag = (fort: string) => send('GET', `${hiveRoot(fort)}/policy/bundles`);
export const saveBundle = (fort: string, bundle: Bundle, tag?: string) => {
  const body = clone(BundleSchema, bundle);
  body.privileged = false; // Hive works it out.
  return send('PUT', `${hiveRoot(fort)}/policy/bundles/${encodeURIComponent(bundle.name)}`, toWireJson(BundleSchema, body), tag);
};
export const giveBundle = (fort: string, assignment: BundleAssignment, tag?: string) => send(
  'POST', `${hiveRoot(fort)}/policy/assignments`, toWireJson(BundleAssignmentSchema, assignment), tag,
);
export const takeBundle = (fort: string, id: string, tag?: string) => send(
  'DELETE', `${hiveRoot(fort)}/policy/assignments/${encodeURIComponent(id)}`, undefined, tag,
);
