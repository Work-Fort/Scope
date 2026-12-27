// SPDX-License-Identifier: Apache-2.0
/**
 * Setting up a project: Flow's plans and runs (`workfort.flow.v1`), and the few
 * things that the person does directly, before there is a plan: a new team in
 * Hive, and access to a forge in Combine. A token goes to Combine only; Flow
 * gets the reference that Combine answers with.
 */
import { create, type DescMessage, type MessageInitShape, type MessageShape } from '@bufbuild/protobuf';
import {
  CancelProjectProvisioningRequestSchema, CancelProjectProvisioningResponseSchema, ConfirmProjectStepRequestSchema,
  ConfirmProjectStepResponseSchema, CreateForgeGrantRequestSchema, CreateForgeGrantResponseSchema, CreateImportSourceRequestSchema,
  CreateImportSourceResponseSchema, GetProjectProvisioningResponseSchema, ListProjectProvisioningsResponseSchema,
  PlanProjectRequestSchema, PlanProjectResponseSchema, ProvisioningErrorCode, ProvisioningErrorSchema, ProvisionTeamRequestSchema,
  ProvisionTeamResponseSchema, PublicationPolicySchema, RefreshProjectStepConfirmationRequestSchema,
  RefreshProjectStepConfirmationResponseSchema, RetryProjectStepRequestSchema, RetryProjectStepResponseSchema,
  RevokeForgeGrantRequestSchema, RevokePublicationConsentRequestSchema, RoleRecordSchema, StartProjectProvisioningRequestSchema,
  StartProjectProvisioningResponseSchema, WorkflowTemplateSchema, InstanceMergePolicySchema,
  type CreateImportSourceResponse, type ForgeGrant, type InstanceMergePolicy, type ListProjectProvisioningsResponse, type PlanProjectResponse,
  type ProjectProvisioningRun, type ProjectStepConfirmation, type PublicationPolicy, type RoleRecord, type TeamRecord, type WorkflowTemplate,
} from '@workfort/proto';
import { decodeEach, decodeWire, listEntries, wireObject } from '../lib/wire';

const enc = encodeURIComponent;
const flow = (fort: string) => `/forts/${enc(fort)}/api/flow/v1`;
const hive = (fort: string) => `/forts/${enc(fort)}/api/hive/v1`;
const combine = (fort: string) => `/forts/${enc(fort)}/api/combine/api/v1`;
const runs = (fort: string) => `${flow(fort)}/project-provisionings`;

/** The most that a page of unfinished runs has. */
export const RUNS_PAGE = 20;

/** A call that was refused or got no answer. `status` is 0 without an answer. */
export class ProvisioningFailure extends Error {
  constructor(readonly status: number, message: string, readonly code = ProvisioningErrorCode.UNSPECIFIED) {
    super(message);
    this.name = 'ProvisioningFailure';
  }
  /** The service is too old for this route, or isn't in the fort. */
  get unsupported() {
    return this.code === ProvisioningErrorCode.UNSPECIFIED && [404, 405, 501].includes(this.status);
  }
}

/** A key for one request, which stays the same when that request is sent again. */
export const newKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function request(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      signal,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ProvisioningFailure(0, 'Could not reach the fort. Check your connection and try again.');
  }
  let answer: unknown;
  try {
    answer = await res.json();
  } catch {
    // Not JSON, for example a proxy's own answer.
  }
  if (res.ok && answer !== undefined) return answer;
  if (res.ok) throw new ProvisioningFailure(res.status, 'The fort sent an answer that can’t be read.');
  try {
    const refused = decodeWire(ProvisioningErrorSchema, answer);
    if (refused.message) throw new ProvisioningFailure(res.status, refused.message, refused.code);
  } catch (e) {
    if (e instanceof ProvisioningFailure) throw e;
  }
  throw new ProvisioningFailure(res.status, `The fort answered with an error (${res.status}).`);
}

/** Sends `input` as a `takes` and reads the answer as a `gives`. */
async function send<T extends DescMessage, G extends DescMessage>(
  gives: G, url: string, takes: T, input: MessageInitShape<T>,
): Promise<MessageShape<G>> {
  return decodeWire(gives, await request('POST', url, wireObject(takes, create(takes, input))));
}
async function read<G extends DescMessage>(gives: G, url: string, signal?: AbortSignal): Promise<MessageShape<G>> {
  return decodeWire(gives, await request('GET', url, undefined, signal));
}
const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new ProvisioningFailure(200, 'The fort sent an answer without the part that was asked for.');
  return value;
};

// --- Plans and runs (Flow) --------------------------------------------------

type Init<S extends DescMessage> = MessageInitShape<S>;

export const planProject = (fort: string, choices: Init<typeof PlanProjectRequestSchema>['choices']): Promise<PlanProjectResponse> =>
  send(PlanProjectResponseSchema, `${flow(fort)}/project-plans`, PlanProjectRequestSchema, { choices });

export const startRun = async (fort: string, planId: string, clientRequestId: string): Promise<ProjectProvisioningRun> =>
  must((await send(StartProjectProvisioningResponseSchema, runs(fort), StartProjectProvisioningRequestSchema, { planId, clientRequestId })).run);

export const listRuns = (fort: string, pageToken = '', signal?: AbortSignal): Promise<ListProjectProvisioningsResponse> => {
  const query = new URLSearchParams({ active_only: 'true', page_size: String(RUNS_PAGE), ...(pageToken ? { page_token: pageToken } : {}) });
  return read(ListProjectProvisioningsResponseSchema, `${runs(fort)}?${query}`, signal);
};

export const getRun = async (fort: string, runId: string, signal?: AbortSignal): Promise<ProjectProvisioningRun> =>
  must((await read(GetProjectProvisioningResponseSchema, `${runs(fort)}/${enc(runId)}`, signal)).run);

const step = (fort: string, runId: string, stepId: string) => `${runs(fort)}/${enc(runId)}/steps/${enc(stepId)}`;

export const retryStep = async (fort: string, runId: string, stepId: string, idempotencyKey: string): Promise<ProjectProvisioningRun> =>
  must((await send(RetryProjectStepResponseSchema, `${step(fort, runId, stepId)}/retry`, RetryProjectStepRequestSchema, { idempotencyKey })).run);

export const askConfirmation = async (
  fort: string, runId: string, stepId: string, input: Init<typeof RefreshProjectStepConfirmationRequestSchema>,
): Promise<ProjectStepConfirmation> =>
  must((await send(
    RefreshProjectStepConfirmationResponseSchema, `${step(fort, runId, stepId)}/confirmation`, RefreshProjectStepConfirmationRequestSchema, input,
  )).confirmation);

export const confirmStep = async (
  fort: string, runId: string, stepId: string, input: Init<typeof ConfirmProjectStepRequestSchema>,
): Promise<ProjectProvisioningRun> =>
  must((await send(ConfirmProjectStepResponseSchema, `${step(fort, runId, stepId)}/confirm`, ConfirmProjectStepRequestSchema, input)).run);

export const cancelRun = async (fort: string, runId: string, idempotencyKey: string): Promise<ProjectProvisioningRun> =>
  must((await send(
    CancelProjectProvisioningResponseSchema, `${runs(fort)}/${enc(runId)}/cancel`, CancelProjectProvisioningRequestSchema, { idempotencyKey },
  )).run);

export const listTemplates = async (fort: string, signal?: AbortSignal): Promise<WorkflowTemplate[]> =>
  decodeEach(WorkflowTemplateSchema, listEntries(await request('GET', `${flow(fort)}/templates`, undefined, signal), 'templates'));

// --- What may leave the fort, after the setup (Flow) --------------------------

const policy = (fort: string, instanceId: string) => `${flow(fort)}/instances/${enc(instanceId)}`;

export const getPublicationPolicy = (fort: string, instanceId: string, signal?: AbortSignal): Promise<PublicationPolicy> =>
  read(PublicationPolicySchema, `${policy(fort, instanceId)}/publication-policy`, signal);
export const getMergePolicy = (fort: string, instanceId: string, signal?: AbortSignal): Promise<InstanceMergePolicy> =>
  read(InstanceMergePolicySchema, `${policy(fort, instanceId)}/merge-policy`, signal);
export const revokePublication = (fort: string, instanceId: string, idempotencyKey: string): Promise<PublicationPolicy> =>
  send(PublicationPolicySchema, `${policy(fort, instanceId)}/publication-policy/revoke`, RevokePublicationConsentRequestSchema, { idempotencyKey });

// --- Before the plan: the person's own calls ----------------------------------

export const listRoles = async (fort: string, signal?: AbortSignal): Promise<RoleRecord[]> =>
  decodeEach(RoleRecordSchema, listEntries(await request('GET', `${hive(fort)}/roles`, undefined, signal), 'roles'));

export const createTeam = async (fort: string, name: string, idempotencyKey: string): Promise<TeamRecord> =>
  must((await send(ProvisionTeamResponseSchema, `${hive(fort)}/provisioning/teams`, ProvisionTeamRequestSchema, {
    idempotencyKey, team: { name, displayName: name },
  })).team);

export const createImportSource = (fort: string, input: Init<typeof CreateImportSourceRequestSchema>): Promise<CreateImportSourceResponse> =>
  send(CreateImportSourceResponseSchema, `${combine(fort)}/import-sources`, CreateImportSourceRequestSchema, input);

export const dropImportSource = async (fort: string, importRef: string): Promise<void> => {
  await request('DELETE', `${combine(fort)}/import-sources/${enc(importRef)}`);
};

export const createGrant = async (fort: string, input: Init<typeof CreateForgeGrantRequestSchema>): Promise<ForgeGrant> =>
  must((await send(CreateForgeGrantResponseSchema, `${combine(fort)}/forge-grants`, CreateForgeGrantRequestSchema, input)).grant);

export const revokeGrant = async (fort: string, grantId: string): Promise<void> => {
  const body = create(RevokeForgeGrantRequestSchema, { idempotencyKey: newKey(), reason: 'Replaced while the project was being set up' });
  await request('POST', `${combine(fort)}/forge-grants/${enc(grantId)}/revoke`, wireObject(RevokeForgeGrantRequestSchema, body));
};
