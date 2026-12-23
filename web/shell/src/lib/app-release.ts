// SPDX-License-Identifier: Apache-2.0
/**
 * Releases of a hosted app that wait for the signed-in user's approval in Flow
 * (`workfort.flow.v1`, `item_gate.proto`).
 *
 * Flow decides who may approve and froze exactly what is approved. Scope shows
 * that and sends the approval; it never changes what is live in Combine itself.
 */
import { create } from '@bufbuild/protobuf';
import {
  ApproveWorkItemRequestSchema,
  fromWireJson,
  ItemGateSchema,
  SearchWorkItemsResponseSchema,
  toWireJson,
  type ItemGate,
  type WorkItemRow,
} from '@workfort/proto';
import type { ServiceInfo } from './api';
import type { AppRef } from './arcade';
import { stripNulls } from './wire';
import { services } from '../stores/services';

/** The kind of approval that puts one build of a web bundle live. */
export const RELEASE_KIND = 'web-bundle-release';
/** Flow can't search by app, so each waiting item's gate is read. This many at most. */
export const MAX_GATES = 100;
const GATES_AT_ONCE = 6;

export class FlowError extends Error {
  constructor(readonly status: number) {
    super(`Flow answered with an error (${status}).`);
    this.name = 'FlowError';
  }
}

export const flowService = (): ServiceInfo | undefined => services().find((s) => s.enabled && s.name === 'flow');

const flowRoot = (fort: string) => `/forts/${encodeURIComponent(fort)}/api/flow/v1`;

/** The exact target Flow froze when the item reached its gate. */
export interface Release extends AppRef {
  itemId: string;
  itemTitle: string;
  /** Names the whole frozen action; the approval is only good for this one. */
  subjectDigest: string;
  channel: string;
  sourceSha: string;
  digest: string;
  priorRevision: bigint;
}

async function read(url: string, signal?: AbortSignal) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal });
  if (!res.ok) throw new FlowError(res.status);
  return stripNulls(await res.json());
}

/** The release of `app` this gate is for, or null when it is for something else or not the user's to approve. */
export function releaseOf(gate: ItemGate, item: Pick<WorkItemRow, 'id' | 'title'>, app: AppRef): Release | null {
  const subject = gate.subject;
  if (!gate.canApprove || subject?.kind !== RELEASE_KIND) return null;
  const detail = (key: string) => subject.details.find((d) => d.key === key)?.value ?? '';
  const channel = detail('channel');
  const digest = detail('artifact_digest');
  const prior = detail('expected_prior_revision');
  if (detail('destination') !== `${app.projectId} / ${app.appId}`) return null;
  // Never offer an approval whose target can't be shown in full.
  if (!channel || !digest || !subject.ref || !subject.digest || !/^\d+$/.test(prior)) return null;
  return {
    ...app,
    itemId: item.id,
    itemTitle: item.title,
    subjectDigest: subject.digest,
    channel,
    sourceSha: subject.ref,
    digest,
    priorRevision: BigInt(prior),
  };
}

/** Reads an item's gate again. Null when it no longer waits for this user. */
export async function readRelease(
  fort: string,
  item: Pick<WorkItemRow, 'id' | 'title'>,
  app: AppRef,
  signal?: AbortSignal,
): Promise<Release | null> {
  const answer = await read(`${flowRoot(fort)}/items/${encodeURIComponent(item.id)}/gate`, signal);
  return releaseOf(fromWireJson(ItemGateSchema, answer), item, app);
}

export interface WaitingReleases {
  releases: Release[];
  /** Items that wait for the user but whose gate wasn't read. */
  unchecked: number;
}

/** The releases of `app` the signed-in user may approve now. */
export async function listReleases(fort: string, app: AppRef, signal?: AbortSignal): Promise<WaitingReleases> {
  const query = new URLSearchParams({
    needs_my_action: 'true',
    action_kind: 'approval',
    step_type: 'gate',
    limit: String(MAX_GATES),
  });
  let answer;
  try {
    answer = await read(`${flowRoot(fort)}/items?${query}`, signal);
  } catch (e) {
    // Someone without access to Flow has nothing to approve there.
    if (e instanceof FlowError && (e.status === 401 || e.status === 403)) return { releases: [], unchecked: 0 };
    throw e;
  }
  const page = fromWireJson(SearchWorkItemsResponseSchema, answer);
  const found: (Release | null)[] = page.items.map(() => null);
  let unchecked = Math.max(0, (page.total ?? 0) - page.items.length);
  let next = 0;
  const worker = async () => {
    while (next < page.items.length) {
      const i = next++;
      try {
        found[i] = await readRelease(fort, page.items[i], app, signal);
      } catch (e) {
        if (signal?.aborted) throw e;
        // The item is gone or not readable any more: not the user's to approve.
        if (!(e instanceof FlowError && (e.status === 403 || e.status === 404))) unchecked += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: GATES_AT_ONCE }, worker));
  return { releases: found.filter((r) => r !== null), unchecked };
}

/**
 * Approves exactly the target the user saw. Flow then has Combine make the
 * build live, once the gate has all its approvals. Throws a {@link FlowError};
 * 409 means the target is not the current one any more.
 */
export async function approveRelease(fort: string, release: Release): Promise<void> {
  const body = create(ApproveWorkItemRequestSchema, { subjectDigest: release.subjectDigest });
  const res = await fetch(`${flowRoot(fort)}/items/${encodeURIComponent(release.itemId)}/approve`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(toWireJson(ApproveWorkItemRequestSchema, body)),
  });
  if (!res.ok) throw new FlowError(res.status);
}
