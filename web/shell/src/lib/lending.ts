// SPDX-License-Identifier: Apache-2.0
/**
 * Who a shared phone can be lent to: the fort's agents (Hive), each with its VM
 * (Nexus), and the running jobs (Nexus). The loan itself is made by the desktop
 * app (`devicebridge/lending.go`), which the tray menu uses too.
 */
import { create, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import {
  AgentRecordSchema, CheckAuthzRequestSchema, CheckAuthzResponseSchema, JobSchema, TeamDirectorySchema, toWireJson, VmSchema,
  WakeAgentRequestSchema, WakeAgentResponseSchema, type AgentRecord, type Job, type TeamDirectory, type Vm, type WakeAgentResponse,
} from '@workfort/proto';
import { lendDevice, type DeviceBridgeDevice, type DeviceBridgeLease, type LoanDuration } from './mobile';
import { formatHostDate, isSameHostDay } from './time-zone';
import { decodeEach, decodeWire, listEntries } from './wire';

/** The device bridge connects to this fort's Nexus (`devicebridge/tunnel.go`). */
export const BRIDGE_FORT = 'default';
export const HIVE = `/forts/${BRIDGE_FORT}/api/hive/v1`;
const NEXUS = `/forts/${BRIDGE_FORT}/api/nexus/v1`;

/** Minutes, or one of the three below. */
export const DURATIONS = [
  { value: 'session', label: 'This session' }, { value: '30', label: '30 min' }, { value: '60', label: '1 hour' },
  { value: '240', label: '4 hours' }, { value: '1440', label: '1 day' }, { value: 'custom', label: 'Custom' },
  { value: 'until_revoked', label: 'Until I revoke it' },
];
/** Until the user picks another in Settings (`loan-duration.ts`). */
export const DEFAULT_DURATION = 'session';
export const isSerial = (d: Pick<DeviceBridgeDevice, 'kind'>): boolean => d.kind === 'serial';
/** What the user calls the device. */
export const nounOf = (d: Pick<DeviceBridgeDevice, 'kind'>): string => (isSerial(d) ? 'serial port' : 'phone');
/** An adapter without an ID of its own is only known for this session. */
export const durationsFor = (d: DeviceBridgeDevice) => DURATIONS.filter((o) => !(d.session_only && o.value === 'until_revoked'));

/** The end of what the fort can write down (year 9999), in seconds. It is no limit of ours. */
const LAST_SECOND = 253_402_300_799;
/**
 * The loan for one of `DURATIONS`; `customMinutes` is for `custom`. Undefined while that is no
 * length of time. Nexus ends every loan with the session, so "This session" has no other end.
 */
export function loanFor(choice: string, customMinutes = 0): LoanDuration | undefined {
  if (choice === 'session' || choice === 'until_revoked') return { untilRevoked: true };
  const seconds = Math.round((choice === 'custom' ? customMinutes : Number(choice)) * 60);
  return seconds > 0 ? { seconds: Math.min(seconds, LAST_SECOND) } : undefined;
}
const dateAt = (ms: number) => new Date(Math.min(ms, LAST_SECOND * 1000));
/** When a loan made now ends, if it has an end. */
export const endOf = (loan: LoanDuration | undefined, now = Date.now()): Date | undefined =>
  (loan && 'seconds' in loan ? dateAt(now + loan.seconds * 1000) : undefined);

export interface Target {
  /** Agent or job ID. */
  id: string;
  kind: 'agent' | 'job';
  name: string;
  about: string;
  /** Agents: the team, as Hive knows it. */
  teamId: string;
  /** Agents: the VM, when there is one. */
  vmId: string;
  /** Agents: no VM is running, so it has to be woken first. */
  asleep: boolean;
}

export class LendingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'LendingError';
  }
  get denied(): boolean { return this.status === 401 || this.status === 403; }
}

export async function request(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, {
      method,
      signal,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new LendingError(0, 'Could not reach the fort.');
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
  decodeEach(AgentRecordSchema, listEntries(await jsonOf(await request('GET', `${HIVE}/agents${query}`, undefined, signal), 'Hive'), 'agents'));

export const readTeams = async (signal?: AbortSignal): Promise<TeamDirectory> =>
  decoded(TeamDirectorySchema, await jsonOf(await request('GET', `${HIVE}/directory/teams`, undefined, signal), 'Hive'), 'Hive');

const readVms = async (signal?: AbortSignal): Promise<Vm[]> =>
  decodeEach(VmSchema, listEntries(await jsonOf(await request('GET', `${NEXUS}/vms`, undefined, signal), 'Nexus'), 'vms'));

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

export function agentTargets(agents: AgentRecord[], teams: TeamDirectory | undefined, vms: Vm[] | undefined): Target[] {
  const teamNames = new Map(teams?.teams.map((t) => [t.id, t.displayName || t.slug]));
  const running = vms && new Set(vms.filter((v) => v.state === 'running' && !v.draining).map((v) => v.id));
  return agents
    .filter((a) => a.id)
    .map((a) => ({
      id: a.id,
      kind: 'agent' as const,
      name: a.name || a.id,
      about: teamNames.get(a.teamId) || a.project || a.id,
      teamId: a.teamId,
      vmId: a.nexusVmId,
      // Without the list of VMs, an agent that has one counts as awake: lending finds out.
      asleep: !a.nexusVmId || (running !== undefined && !running.has(a.nexusVmId)),
    }));
}

export async function loadAgents(signal?: AbortSignal): Promise<Target[]> {
  const optional = <T>(p: Promise<T>) => p.catch(() => undefined);
  const teamsRead = optional(readTeams(signal));
  const vmsRead = optional(readVms(signal));
  let agents: AgentRecord[];
  try {
    agents = await readAgents('', signal);
  } catch (e) {
    const teams = e instanceof LendingError && e.denied ? await teamsRead : undefined;
    if (!teams) throw e;
    agents = await readAgentsByTeam(teams, signal);
  }
  const targets = agentTargets(agents, await teamsRead, await vmsRead);
  rememberNames(targets);
  return targets;
}

/** Names of the VMs' agents, for the loans in Settings. */
const agentNames = new Map<string, string>();
function rememberNames(targets: Target[]): void {
  for (const t of targets) if (t.vmId) agentNames.set(t.vmId, t.name);
}
/** Who has the phone: the agent whose VM it is, else what Nexus says. */
export const holderName = (lease: DeviceBridgeLease): string =>
  (lease.vm_id && agentNames.get(lease.vm_id)) || lease.lessee || lease.job_id || '';
export const knowsHolder = (lease: DeviceBridgeLease): boolean => !lease.vm_id || agentNames.has(lease.vm_id);

const holds = async (capability: string, teamId: string, signal?: AbortSignal): Promise<boolean> => {
  const body = create(CheckAuthzRequestSchema, { capability, resource: teamId ? { type: 'team', team: teamId } : undefined });
  const res = await request('POST', `${HIVE}/authz/check`, toWireJson(CheckAuthzRequestSchema, body), signal);
  return decoded(CheckAuthzResponseSchema, await jsonOf(res, 'Hive'), 'Hive').allowed;
};
/** Whether the user may wake the agents of a team. Either capability is enough for Hive. */
export const mayWake = async (teamId: string, signal?: AbortSignal): Promise<boolean> =>
  (await holds('agent:wake', teamId, signal)) || holds('agent:manage', teamId, signal);

// --- Jobs --------------------------------------------------------------------

/** The most jobs Nexus returns at once. */
const JOBS_PAGE = 500;

export function minutesAgo(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
}

export function jobTargets(jobs: Job[]): Target[] {
  return jobs
    .filter((j) => j.id && j.state === 'running')
    .map((j) => ({
      id: j.id,
      kind: 'job' as const,
      name: j.id,
      about: [j.owner ? `Started by ${j.owner}` : 'Started', minutesAgo(j.startedAt)].filter(Boolean).join(', '),
      teamId: '',
      vmId: '',
      asleep: false,
    }));
}

export async function loadJobs(signal?: AbortSignal): Promise<Target[]> {
  const res = await request('GET', `${NEXUS}/jobs?state=running&limit=${JOBS_PAGE}`, undefined, signal);
  return jobTargets(decodeEach(JobSchema, listEntries(await jsonOf(res, 'Nexus'), 'jobs')));
}

// --- Search ------------------------------------------------------------------

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** What a search looks at. */
export interface Findable {
  id: string;
  kind: string;
  name: string;
  about: string;
  asleep?: boolean;
}

/**
 * The targets with every word of `query` in the name, ID or description. A
 * search puts the best name matches first, awake or not; without one, the
 * agents that can use the phone right away come first.
 */
export function findTargets<T extends Findable>(all: T[], query: string): T[] {
  const text = query.toLowerCase().trim().replace(/\s+/g, ' ');
  const words = text.split(' ').filter(Boolean);
  const rank = (t: T) => {
    if (!words.length) return Number(t.asleep);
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
    // Jobs keep Nexus's order.
    .sort((a, b) => a.rank - b.rank || (a.t.kind === 'job' ? 0 : byName.compare(a.t.name, b.t.name)))
    .map(({ t }) => t);
}

// --- Lending -----------------------------------------------------------------

const VM_POLL_MS = 1500;
const VM_START_MS = 90_000;
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal!.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

async function wake(agent: Target, signal?: AbortSignal): Promise<WakeAgentResponse> {
  const body = create(WakeAgentRequestSchema, { reason: 'a device is lent to it' });
  const res = await request('POST', `${HIVE}/agents/${encodeURIComponent(agent.id)}/wake`, toWireJson(WakeAgentRequestSchema, body), signal);
  // Refusals have the same body, with the reason.
  const answer = decoded(WakeAgentResponseSchema, await res.json().catch(() => undefined), 'Hive');
  if (res.ok && (answer.status === 'waking' || answer.status === 'already_running')) return answer;
  if (res.status === 403) throw new LendingError(403, `You may not wake ${agent.name}.`);
  throw new LendingError(res.status, `${agent.name} can’t be woken${answer.error ? `: ${answer.error}` : '.'}`);
}

/** Nexus would take a loan to a VM that isn't running yet, but the phone couldn't be reached from it. */
async function untilRunning(agent: Target, vmId: string, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + VM_START_MS;
  for (;;) {
    const res = await request('GET', `${NEXUS}/vms/${encodeURIComponent(vmId)}`, undefined, signal);
    // 404: the new VM isn't listed yet.
    if (res.status !== 404) {
      const vm = decoded(VmSchema, await jsonOf(res, 'Nexus'), 'Nexus');
      if (vm.state === 'running' && vm.ip) return;
    }
    if (Date.now() >= deadline) throw new LendingError(0, `${agent.name} is still starting. Try again in a minute.`);
    await pause(VM_POLL_MS, signal);
  }
}

/** Lends a phone; wakes the agent first when it is asleep. `signal` stops the wait, not a loan already made. */
export async function lend(deviceId: string, to: Target, duration: LoanDuration, signal?: AbortSignal): Promise<void> {
  if (to.kind === 'job') return lendDevice(deviceId, { jobId: to.id }, duration);
  let vmId = to.vmId;
  if (to.asleep) {
    // Hive may have made a new VM.
    vmId = (await wake(to, signal)).nexusVmId || vmId;
    if (!vmId) throw new LendingError(0, `${to.name} has no VM to lend it to.`);
    await untilRunning(to, vmId, signal);
    signal?.throwIfAborted();
  }
  await lendDevice(deviceId, { vmId }, duration);
  rememberNames([{ ...to, vmId }]);
}

// --- Text --------------------------------------------------------------------

/** `14:30` today, else `Fri 1 Jan, 14:30`, in the user's clock format and time zone. */
export function endText(end: Date, now = new Date()): string {
  const hourCycle = typeof window !== 'undefined' ? window.__WORKFORT_HOUR_CYCLE__ : undefined;
  const time = formatHostDate(end, { hour: 'numeric', minute: '2-digit', ...(hourCycle ? { hourCycle } : {}) });
  if (isSameHostDay(end, now)) return time;
  return `${formatHostDate(end, { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`;
}

export function loanEnd(lease: DeviceBridgeLease): Date | undefined {
  const end = lease.expires_at ? new Date(lease.expires_at) : undefined;
  return end && !Number.isNaN(end.getTime()) ? end : undefined;
}

/** The end after adding a duration, as `devicebridge/lending.go` works it out. */
export const extendedEnd = (lease: DeviceBridgeLease, add: LoanDuration | undefined, now = Date.now()): Date | undefined =>
  endOf(add, Math.max(loanEnd(lease)?.getTime() ?? now, now));

/** Who has a phone and until when, under its name. */
export function phoneCaption(d: DeviceBridgeDevice): string {
  if (d.lease) {
    const name = holderName(d.lease);
    const who = d.lease.lent_by || d.lease.local ? `Lent${name ? ` to ${name}` : ''}` : `Leased${name ? ` by ${name}` : ''}`;
    const end = loanEnd(d.lease);
    return end ? `${who} until ${endText(end)}` : who;
  }
  if (d.streaming) return 'In use';
  return d.device_id ? 'Not lent to anyone' : 'Not shared';
}
