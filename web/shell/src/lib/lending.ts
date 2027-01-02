// SPDX-License-Identifier: Apache-2.0
/**
 * The fort's agents and teams (Hive), for the allow-list of a shared device, and
 * who has a device now.
 */
import type { DescMessage, MessageShape } from '@bufbuild/protobuf';
import { AgentRecordSchema, TeamDirectorySchema, type AgentRecord, type TeamDirectory } from '@workfort/proto';
import { websiteLabel } from '../new-browser/website';
import { hostHas, type DeviceBridgeDevice, type DeviceBridgeLease } from './mobile';
import { decodeEach, decodeWire, listEntries } from './wire';

/** The device bridge connects to this fort's Nexus (`devicebridge/tunnel.go`). */
export const BRIDGE_FORT = 'default';
export const HIVE = `/forts/${BRIDGE_FORT}/api/hive/v1`;
export const NEXUS = `/forts/${BRIDGE_FORT}/api/nexus/v1`;

export const isSerial = (d: Pick<DeviceBridgeDevice, 'kind'>): boolean => d.kind === 'serial';
export const isBrowser = (d: Pick<DeviceBridgeDevice, 'kind'>): boolean => d.kind === 'browser';
export const isShell = (d: Pick<DeviceBridgeDevice, 'kind'>): boolean => d.kind === 'shell';
/** A tab of the user's own browser, and not a browser for agents. */
export const isTab = (d: Pick<DeviceBridgeDevice, 'kind' | 'session_only'>): boolean => isBrowser(d) && !!d.session_only;
/** Its name in a list. The title and website of its page tell a shared tab from the others. */
export const nameOf = (d: Pick<DeviceBridgeDevice, 'label' | 'page_title' | 'page_origin'>): string =>
  (d.page_title ? [d.page_title, d.page_origin && websiteLabel(d.page_origin)].filter(Boolean).join(', ') : d.label);
/** What the user calls the device. */
export const nounOf = (d: Pick<DeviceBridgeDevice, 'kind' | 'session_only'>): string =>
  (isShell(d) ? 'shell' : isSerial(d) ? 'serial port' : isTab(d) ? 'tab' : isBrowser(d) ? 'browser' : 'phone');
/** Containers on this computer reach a phone that is shared with them, and nothing else, at `local_listen`. */
export const sharesLocally = (d: DeviceBridgeDevice, localListen: string | null | undefined): boolean =>
  !!localListen && d.kind === 'adb' && hostHas('lend_device_locally');

/** An agent. */
export interface Target {
  id: string;
  name: string;
  about: string;
  /** Its VM, when there is one. */
  vmId: string;
}

export class LendingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'LendingError';
  }
  get denied(): boolean { return this.status === 401 || this.status === 403; }
}

/** What asks the fort in the app's own windows, which have no way to it but the app's commands. */
let instead: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
export function askThrough(other: NonNullable<typeof instead>): void {
  instead = other;
}

export async function request(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const init: RequestInit = {
    method,
    signal,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  try {
    return await (instead ? instead(url, init) : fetch(url, init));
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new LendingError(0, 'Could not reach the Fort.');
  }
}

export async function jsonOf(res: Response, service: string): Promise<unknown> {
  if (!res.ok) throw new LendingError(res.status, `${service} answered with an error (${res.status}).`);
  try {
    return await res.json();
  } catch {
    throw new LendingError(res.status, `${service} sent an answer that can’t be read.`);
  }
}

export function decoded<S extends DescMessage>(schema: S, raw: unknown, service: string): MessageShape<S> {
  try {
    return decodeWire(schema, raw);
  } catch {
    throw new LendingError(200, `${service} sent an answer that can’t be read.`);
  }
}

// --- Agents ------------------------------------------------------------------

const readAgents = async (query: string, signal?: AbortSignal): Promise<AgentRecord[]> =>
  decodeEach(AgentRecordSchema, listEntries(await jsonOf(await request('GET', `${HIVE}/agents${query}`, undefined, signal), 'Teams'), 'agents'));

export const readTeams = async (signal?: AbortSignal): Promise<TeamDirectory> =>
  decoded(TeamDirectorySchema, await jsonOf(await request('GET', `${HIVE}/directory/teams`, undefined, signal), 'Teams'), 'Teams');

/** How many teams are asked for their agents at once. */
const TEAMS_AT_ONCE = 6;

/**
 * Hive lists everyone's agents only to those who may read every team. For the
 * others, each team is asked on its own, and those they may not read are left out.
 */
async function readAgentsByTeam(teams: TeamDirectory, signal?: AbortSignal): Promise<AgentRecord[]> {
  const waiting = teams.teams.map((t) => t.id);
  const found: AgentRecord[] = [];
  let readable = 0;
  const work = async () => {
    for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
      try {
        found.push(...await readAgents(`?team_id=${encodeURIComponent(id)}`, signal));
        readable += 1;
      } catch (e) {
        if (!(e instanceof LendingError && e.denied)) throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: TEAMS_AT_ONCE }, work));
  if (!readable) throw new LendingError(403, 'You don’t have access to any team’s agents. An admin can give it to you.');
  return found;
}

export function agentTargets(agents: AgentRecord[], teams: TeamDirectory | undefined): Target[] {
  const teamNames = new Map(teams?.teams.map((t) => [t.id, t.displayName || t.slug]));
  return agents
    .filter((a) => a.id)
    .map((a) => ({ id: a.id, name: a.name || a.id, about: teamNames.get(a.teamId) || a.project || a.id, vmId: a.nexusVmId }));
}

export async function loadAgents(signal?: AbortSignal): Promise<Target[]> {
  const teamsRead = readTeams(signal).catch(() => undefined);
  let agents: AgentRecord[];
  try {
    agents = await readAgents('', signal);
  } catch (e) {
    const teams = e instanceof LendingError && e.denied ? await teamsRead : undefined;
    if (!teams) throw e;
    agents = await readAgentsByTeam(teams, signal);
  }
  const targets = agentTargets(agents, await teamsRead);
  rememberNames(targets);
  return targets;
}

/** Names of the VMs' agents, for the devices in Settings. */
const agentNames = new Map<string, string>();
function rememberNames(targets: Target[]): void {
  for (const t of targets) if (t.vmId) agentNames.set(t.vmId, t.name);
}
/** Who has the phone: the agent whose VM it is, else what Nexus says. */
export const holderName = (lease: DeviceBridgeLease): string =>
  (lease.vm_id && agentNames.get(lease.vm_id)) || lease.lessee || lease.job_id || '';
export const knowsHolder = (lease: DeviceBridgeLease): boolean => !lease.vm_id || agentNames.has(lease.vm_id);

// --- Search ------------------------------------------------------------------

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** What a search looks at. */
export interface Findable {
  id: string;
  name: string;
  about: string;
}

const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
/** Those with every word of `query` in `text`, in the same order. */
export function filterBy<T>(all: T[], query: string, text: (item: T) => string): T[] {
  const words = wordsOf(query);
  return words.length ? all.filter((item) => { const t = text(item).toLowerCase(); return words.every((w) => t.includes(w)); }) : all;
}

/**
 * The targets with every word of `query` in the name, ID or description. A
 * search puts the best name matches first.
 */
export function findTargets<T extends Findable>(all: T[], query: string): T[] {
  const text = query.toLowerCase().trim().replace(/\s+/g, ' ');
  const words = text.split(' ').filter(Boolean);
  const rank = (t: T) => {
    if (!words.length) return 0;
    const name = t.name.toLowerCase();
    if (name === text || t.id.toLowerCase() === text) return 0;
    if (name.startsWith(text)) return 1;
    return words.every((w) => name.includes(w)) ? 2 : 3;
  };
  return all
    .filter((t) => {
      const fields = `${t.name}\n${t.id}\n${t.about}`.toLowerCase();
      return words.every((w) => fields.includes(w));
    })
    .map((t) => ({ t, rank: rank(t) }))
    .sort((a, b) => a.rank - b.rank || byName.compare(a.t.name, b.t.name))
    .map(({ t }) => t);
}

// --- Text --------------------------------------------------------------------

export const inUse = (d: DeviceBridgeDevice): boolean => d.enabled && (!!d.lease || d.streaming);
/** Who has a device now, under its name. */
export function phoneCaption(d: DeviceBridgeDevice): string {
  if (d.problem === 'not_with_account') return 'Not available with the separate account';
  const wsl = isShell(d) && d.local_id.startsWith('shell:wsl:') ? ' · WSL' : '';
  if (!d.enabled) return `Not shared${wsl}`;
  const holder = d.lease ? holderName(d.lease) : '';
  if (inUse(d)) return `In use${holder ? ` by ${holder}` : ''}`;
  if (d.problem === 'not_available') return 'Not available';
  return (d.device_id ? 'Ready' : 'Not shared') + wsl;
}
