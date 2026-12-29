// SPDX-License-Identifier: Apache-2.0
/**
 * Which services share their permissions (`workfort.policy.v1`), and Hive's team
 * directory. The permissions themselves are read and saved by `@workfort/ui`.
 */
import type { DescMessage, MessageShape } from '@bufbuild/protobuf';
import { fromWireJson, TeamDirectorySchema, type TeamDirectory } from '@workfort/proto';
import type { ServiceInfo } from '../lib/api';
import { capabilityBase } from '../lib/capability-base';
import { stripNulls } from '../lib/wire';

export const POLICY_CAPABILITY = 'workfort.policy.v1';
export const servesPolicy = (s: ServiceInfo) => !!s.capabilities?.includes(POLICY_CAPABILITY);
/** Null when the service doesn't say where it serves the contract, which it must. */
export const policyBase = (fort: string, svc: ServiceInfo | undefined) => capabilityBase(fort, svc, POLICY_CAPABILITY);

async function call<S extends DescMessage>(schema: S, method: string, url: string, signal?: AbortSignal): Promise<MessageShape<S>> {
  let res: Response;
  try {
    res = await fetch(url, { method, signal, headers: { accept: 'application/json' } });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error('Could not reach the fort.');
  }
  const body: any = await res.json().catch(() => undefined);
  if (!res.ok) {
    // Each service has its own error format; most have one of these fields.
    const message = [body?.detail, body?.message, body?.error].find((m) => typeof m === 'string' && m);
    throw new Error(message || `The fort answered with an error (${res.status}).`);
  }
  try {
    return fromWireJson(schema, stripNulls(body));
  } catch {
    throw new Error('The fort sent an answer that Scope can’t read.');
  }
}

export const getDirectory = (fort: string, signal?: AbortSignal): Promise<TeamDirectory> =>
  call(TeamDirectorySchema, 'GET', `/forts/${encodeURIComponent(fort)}/api/hive/v1/directory/teams`, signal);
