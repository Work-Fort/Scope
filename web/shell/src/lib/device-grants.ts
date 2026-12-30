// SPDX-License-Identifier: Apache-2.0
/**
 * The allow-list of a phone, in Hive: the agents and teams that may use it on
 * their own whenever it is shared, unlike a loan (`lending.ts`), which is for
 * one agent or job and ends. Kept under the phone's hardware serial, so it
 * outlives Nexus's device ID.
 */
import { create } from '@bufbuild/protobuf';
import {
  DeviceGrantsSchema, ProblemSchema, PutDeviceGrantsRequestSchema, toWireJson, type DeviceGrants, type TeamDirectory,
} from '@workfort/proto';
import { decoded, HIVE, jsonOf, LendingError, loadAgents, nounOf, readTeams, request } from './lending';
import type { DeviceBridgeDevice } from './mobile';
import { decodeEach } from './wire';

/** The most agents and teams Hive takes for one device. */
export const MAX_GRANTS = 256;

export type Phone = Pick<DeviceBridgeDevice, 'kind' | 'serial' | 'session_only'>;
/** `kind` is `agent` or `team`. */
export interface Grantee { kind: string; id: string }
export interface GranteeInfo extends Grantee { name: string; about: string }
export const granteeKey = (g: Grantee): string => `${g.kind}:${g.id}`;

// --- The list ----------------------------------------------------------------

const grantsUrl = (d: Phone) => `${HIVE}/me/devices/${encodeURIComponent(d.kind)}/${encodeURIComponent(d.serial)}/grants`;

/** Passes a success on. A refusal says what to do, or else Hive's reason. */
async function accepted(res: Response): Promise<Response> {
  if (res.ok) return res;
  if (res.status === 401) throw new LendingError(401, 'You aren’t signed in to the fort. Sign in and try again.');
  if (res.status === 403) {
    throw new LendingError(403, 'The fort didn’t allow this. Sign in with your own account to manage your phones.');
  }
  const [problem] = decodeEach(ProblemSchema, [await res.json().catch(() => undefined)]);
  throw new LendingError(res.status, problem?.detail || problem?.title || `Hive answered with an error (${res.status}).`);
}

const granteesIn = (answer: DeviceGrants): Grantee[] => answer.grants.map(({ kind, id }) => ({ kind, id }));

export async function loadGrants(d: Phone, signal?: AbortSignal): Promise<Grantee[]> {
  const res = await accepted(await request('GET', grantsUrl(d), undefined, signal));
  return granteesIn(decoded(DeviceGrantsSchema, await jsonOf(res, 'Hive'), 'Hive'));
}

/** Replaces the whole list of a device with an ID of its own; without anyone in it, clears it. Returns the list as Hive has it now. */
export async function saveGrants(d: Phone, grantees: Grantee[]): Promise<Grantee[]> {
  // The next adapter could never get this ID, and nobody could find the list again.
  if (d.session_only) throw new LendingError(0, 'No unique hardware ID. Access lasts for this session only.');
  if (!grantees.length) {
    await accepted(await request('DELETE', grantsUrl(d)));
    return [];
  }
  const body = create(PutDeviceGrantsRequestSchema, { grants: grantees.map(({ kind, id }) => ({ kind, id })) });
  const res = await accepted(await request('PUT', grantsUrl(d), toWireJson(PutDeviceGrantsRequestSchema, body)));
  return granteesIn(decoded(DeviceGrantsSchema, await jsonOf(res, 'Hive'), 'Hive'));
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

export const teamGrantees = (directory: TeamDirectory): GranteeInfo[] =>
  directory.teams.filter((t) => t.id).map((t) => ({ kind: 'team', id: t.id, name: t.displayName || t.slug || t.id, about: t.slug }));
export const loadTeamGrantees = async (signal?: AbortSignal): Promise<GranteeInfo[]> => remember(teamGrantees(await readTeams(signal)));

let naming: Promise<void> | undefined;
/** Learns the names, once for all the phones that ask at the same time. A list that can't be read leaves the IDs. */
export function learnNames(): Promise<void> {
  naming ??= Promise.allSettled([loadAgentGrantees(), loadTeamGrantees()]).then(() => { naming = undefined; });
  return naming;
}

// --- Text --------------------------------------------------------------------

const NAMED = 3;
/** Who may use a phone, in one line, however many they are. */
export function grantsCaption(grantees: Grantee[], d: Pick<Phone, 'kind'> = { kind: 'adb' }): string {
  if (!grantees.length) return `None. Only you can use this ${nounOf(d)}, or lend it.`;
  const names = grantees.slice(0, NAMED).map((g) => `${granteeInfo(g).name}${g.kind === 'team' ? ' (team)' : ''}`);
  const more = grantees.length - names.length;
  return more ? `${names.join(', ')} and ${more} more` : names.join(', ');
}
