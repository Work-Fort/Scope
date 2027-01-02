// SPDX-License-Identifier: Apache-2.0
/**
 * Who may use a shared device on their own, besides its owner: agents and teams.
 * Hive keeps that of a phone, serial port or isolated browser under its serial, so it
 * outlives Nexus's device ID. Of a device whose serial is made up for one share, Nexus
 * keeps it in memory until the share ends, and nothing is written in Hive.
 */
import { create } from '@bufbuild/protobuf';
import {
  DeviceGrantsSchema, ProblemSchema, PutDeviceGrantsRequestSchema, PutRemoteDeviceSessionGrantsRequestSchema, RemoteDeviceSessionGrantsSchema,
  toWireJson, type TeamDirectory,
} from '@workfort/proto';
import { decoded, HIVE, jsonOf, LendingError, loadAgents, NEXUS, nounOf, readTeams, request } from './lending';
import type { DeviceBridgeDevice } from './mobile';
import { decodeEach } from './wire';

export type Shared = Pick<DeviceBridgeDevice, 'kind' | 'serial' | 'session_only' | 'device_id'>;
/** `kind` is `agent` or `team`. */
export interface Grantee { kind: string; id: string }
/** `about`: an agent's team, or how many agents a team has; '' if that isn't known. */
export interface GranteeInfo extends Grantee { name: string; about: string }
export const granteeKey = (g: Grantee): string => `${g.kind}:${g.id}`;

// --- The list ----------------------------------------------------------------

const grantsUrl = (d: Shared) => `${HIVE}/me/devices/${encodeURIComponent(d.kind)}/${encodeURIComponent(d.serial)}/grants`;
function sessionUrl(d: Shared): string {
  if (!d.device_id) throw new LendingError(0, 'Could not reach the Fort.');
  return `${NEXUS}/remote-devices/${encodeURIComponent(d.device_id)}/session-grants`;
}

/** Passes a success on. A refusal says what to do, or else the service's reason. */
async function accepted(res: Response, d: Shared): Promise<Response> {
  if (res.ok) return res;
  if (res.status === 401) throw new LendingError(401, 'You aren’t signed in to the Fort. Sign in and try again.');
  if (res.status === 403) {
    throw new LendingError(403, `The Fort didn’t allow this. Sign in with your own account to manage your ${nounOf(d)}s.`);
  }
  const [problem] = decodeEach(ProblemSchema, [await res.json().catch(() => undefined)]);
  throw new LendingError(res.status, problem?.detail || problem?.title || `${serviceOf(d)} answered with an error (${res.status}).`);
}
const serviceOf = (d: Shared) => (d.session_only ? 'Compute' : 'Teams');

const granteesIn = (answer: { grants: Grantee[] }): Grantee[] => answer.grants.map(({ kind, id }) => ({ kind, id }));
const listIn = async (res: Response, d: Shared): Promise<Grantee[]> => {
  const raw = await jsonOf(res, serviceOf(d));
  return granteesIn(d.session_only ? decoded(RemoteDeviceSessionGrantsSchema, raw, 'Compute') : decoded(DeviceGrantsSchema, raw, 'Teams'));
};

/** Only for a device that is on: the question tells the fort of its serial. */
export async function loadGrants(d: Shared, signal?: AbortSignal): Promise<Grantee[]> {
  const res = d.session_only ? await request('GET', sessionUrl(d), undefined, signal) : await request('GET', grantsUrl(d), undefined, signal);
  return listIn(await accepted(res, d), d);
}

/**
 * Replaces the whole list; without anyone in it, clears it. Returns the list as the fort has it now.
 * `notifyDirect`: Nexus tells the agents that are new in the list. Hive has no such notice.
 */
export async function saveGrants(d: Shared, grantees: Grantee[], notifyDirect = false): Promise<Grantee[]> {
  const grants = grantees.map(({ kind, id }) => ({ kind, id }));
  if (d.session_only) {
    const body = create(PutRemoteDeviceSessionGrantsRequestSchema, { grants, notifyDirect });
    return listIn(await accepted(await request('PUT', sessionUrl(d), toWireJson(PutRemoteDeviceSessionGrantsRequestSchema, body)), d), d);
  }
  if (!grants.length) {
    await accepted(await request('DELETE', grantsUrl(d)), d);
    return [];
  }
  const body = create(PutDeviceGrantsRequestSchema, { grants });
  return listIn(await accepted(await request('PUT', grantsUrl(d), toWireJson(PutDeviceGrantsRequestSchema, body)), d), d);
}

/**
 * Adds or removes these, and leaves alone what somebody changed elsewhere meanwhile.
 * Returns the whole list: new ones first, and then as in `shown`.
 * Agents that are added are told so, unless a team is among them or they were picked in `bulk` ("Select all").
 */
export async function changeGrants(
  d: Shared, change: 'add' | 'remove', grantees: Grantee[], shown: Grantee[], { bulk = false } = {},
): Promise<Grantee[]> {
  const keys = new Set(grantees.map(granteeKey));
  const others = (await loadGrants(d)).filter((g) => !keys.has(granteeKey(g)));
  const notifyDirect = change === 'add' && !bulk && grantees.every((g) => g.kind === 'agent');
  const saved = await saveGrants(d, change === 'add' ? [...grantees, ...others] : others, notifyDirect);
  return newestFirst(saved, change === 'add' ? grantees : [], shown);
}

/** Those that were added come first, and then the others as in `shown`. */
export function newestFirst(all: Grantee[], added: Grantee[], shown: Grantee[]): Grantee[] {
  const rank = new Map([...added, ...shown].map((g, i) => [granteeKey(g), i] as const).reverse());
  const last = added.length + shown.length;
  return [...all].sort((a, b) => (rank.get(granteeKey(a)) ?? last) - (rank.get(granteeKey(b)) ?? last));
}

// --- Names -------------------------------------------------------------------

const known = new Map<string, GranteeInfo>();
const remember = (all: GranteeInfo[]): GranteeInfo[] => {
  for (const g of all) known.set(granteeKey(g), g);
  return all;
};
export const knowsGrantee = (g: Grantee): boolean => known.has(granteeKey(g));
/** The ID stands in for the name of an agent or team that is gone or that the user may not see. */
export const granteeInfo = (g: Grantee): GranteeInfo => known.get(granteeKey(g)) ?? { kind: g.kind, id: g.id, name: g.id, about: '' };

export const loadAgentGrantees = async (signal?: AbortSignal): Promise<GranteeInfo[]> =>
  remember((await loadAgents(signal)).map(({ id, name, about }) => ({ kind: 'agent', id, name, about })));

const agentCount = (n: number) => (n ? `${n.toLocaleString('en')} ${n === 1 ? 'agent' : 'agents'}` : '');
export const teamGrantees = (directory: TeamDirectory): GranteeInfo[] =>
  directory.teams.filter((t) => t.id).map((t) => ({
    kind: 'team', id: t.id, name: t.displayName || t.slug || t.id, about: agentCount(t.members.filter((m) => m.kind === 'agent').length),
  }));
export const loadTeamGrantees = async (signal?: AbortSignal): Promise<GranteeInfo[]> => remember(teamGrantees(await readTeams(signal)));

let naming: Promise<void> | undefined;
/** Learns the names, once for all the devices that ask at the same time. A list that can't be read leaves the IDs. */
export function learnNames(): Promise<void> {
  naming ??= Promise.allSettled([loadAgentGrantees(), loadTeamGrantees()]).then(() => { naming = undefined; });
  return naming;
}

// --- Text --------------------------------------------------------------------

/** Who may use a device, in a few words. */
export function grantsSummary(grantees: Grantee[]): string {
  if (!grantees.length) return 'Only you';
  const { name } = granteeInfo(grantees[0]!);
  return grantees.length === 1 ? name : `${name}, +${(grantees.length - 1).toLocaleString('en')}`;
}
