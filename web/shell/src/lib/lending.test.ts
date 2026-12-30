// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceBridgeDevice, DeviceBridgeLease } from './mobile';

const lendDevice = vi.hoisted(() => vi.fn());
vi.mock('./mobile', async (importOriginal) => ({ ...(await importOriginal<typeof import('./mobile')>()), lendDevice }));

const { durationsFor, endText, extendedEnd, findTargets, lend, loanFor, loadAgents, loadJobs, mayWake, minutesAgo, phoneCaption } = await import('./lending');
const { loanDurationFrom } = await import('./loan-duration');
type Target = import('./lending').Target;

const HIVE = '/forts/default/api/hive/v1';
const NEXUS = '/forts/default/api/nexus/v1';
type Answer = { status?: number; json?: unknown };
let answers: Record<string, Answer | ((body: unknown) => Answer)>;
let calls: Array<{ key: string; body: unknown }>;

const agent = (id: string, vm: string, team = 't1') => ({
  ID: id, Name: id.toUpperCase(), TeamID: team, NexusVMID: vm, Runtime: 'claude', LeaseExpiresAt: '0001-01-01T00:00:00Z', Roles: null,
});
const TEAMS = { etag: 'x', teams: [{ id: 't1', slug: 'scope', display_name: 'Scope' }, { id: 't2', slug: 'nexus', display_name: '' }] };

beforeEach(() => {
  calls = [];
  answers = {
    [`GET ${HIVE}/agents`]: { json: [agent('b', 'vm-b'), agent('a', 'vm-a', 't2'), agent('c', '')] },
    [`GET ${HIVE}/directory/teams`]: { json: TEAMS },
    [`GET ${NEXUS}/vms`]: { json: [{ id: 'vm-a', state: 'stopped' }, { id: 'vm-b', state: 'running' }] },
  };
  lendDevice.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ key, body });
    const found = answers[key] ?? { status: 404, json: {} };
    const { status = 200, json } = typeof found === 'function' ? found(body) : found;
    return new Response(JSON.stringify(json), { status });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('loanDurationFrom', () => {
  it('takes one of the durations, else this session', () => {
    expect(loanDurationFrom({ defaultLoanMinutes: 30 })).toBe('30');
    expect(loanDurationFrom({ defaultLoanMinutes: 'until_revoked' })).toBe('until_revoked');
    expect(loanDurationFrom({ defaultLoanMinutes: 10080 })).toBe('1440'); // no longer offered; never longer than chosen
    for (const prefs of [undefined, null, {}, { defaultLoanMinutes: 45 }, { defaultLoanMinutes: null }, { defaultLoanMinutes: '30' }, { defaultLoanMinutes: 'custom' }]) {
      expect(loanDurationFrom(prefs)).toBe('session');
    }
  });
});

describe('loanFor', () => {
  it('says how long, and never nothing or zero', () => {
    expect(loanFor('session')).toEqual({ untilRevoked: true });
    expect(loanFor('until_revoked')).toEqual({ untilRevoked: true });
    expect(loanFor('30')).toEqual({ seconds: 1800 });
    expect(loanFor('custom', 400 * 1440)).toEqual({ seconds: 34_560_000 });
    for (const minutes of [0, -5, NaN]) expect(loanFor('custom', minutes)).toBeUndefined();
  });

  it('offers an adapter without an ID nothing that outlives the session', () => {
    const device = { local_id: 'serial:x', kind: 'serial', serial: 'session:x', label: 'x' } as DeviceBridgeDevice;
    const labels = (d: DeviceBridgeDevice) => durationsFor(d).map((o) => o.label);
    expect(labels(device)).toEqual(['This session', '30 min', '1 hour', '4 hours', '1 day', 'Custom', 'Until I revoke it']);
    expect(labels({ ...device, session_only: true })).not.toContain('Until I revoke it');
  });
});

describe('loadAgents', () => {
  it('joins agents with their team and with whether their VM runs', async () => {
    const byId = Object.fromEntries((await loadAgents()).map((t) => [t.id, t]));
    expect(byId.b).toEqual({ id: 'b', kind: 'agent', name: 'B', about: 'Scope', teamId: 't1', vmId: 'vm-b', asleep: false });
    expect(byId.a).toMatchObject({ about: 'nexus', asleep: true });
    // Its VM was removed.
    expect(byId.c).toMatchObject({ vmId: '', asleep: true });
  });

  it('asks team by team when the user may not list every agent', async () => {
    answers[`GET ${HIVE}/agents`] = { status: 403, json: {} };
    answers[`GET ${HIVE}/agents?team_id=t1`] = { json: [agent('b', 'vm-b')] };
    answers[`GET ${HIVE}/agents?team_id=t2`] = { status: 403, json: {} };
    expect((await loadAgents()).map((t) => t.id)).toEqual(['b']);
  });

  it('says so when no team is readable, and passes other errors on', async () => {
    for (const q of ['', '?team_id=t1', '?team_id=t2']) answers[`GET ${HIVE}/agents${q}`] = { status: 403, json: {} };
    await expect(loadAgents()).rejects.toThrow(/don’t have access to any team/);
    answers[`GET ${HIVE}/agents`] = { status: 502, json: {} };
    await expect(loadAgents()).rejects.toThrow('Hive answered with an error (502).');
  });

  it('still lists agents when teams and VMs can’t be read', async () => {
    delete answers[`GET ${HIVE}/directory/teams`];
    delete answers[`GET ${NEXUS}/vms`];
    const list = await loadAgents();
    expect(list.find((t) => t.id === 'a')).toMatchObject({ about: 'a', asleep: false });
    expect(list.find((t) => t.id === 'c')!.asleep).toBe(true);
  });
});

it('lists running jobs with who started them', async () => {
  answers[`GET ${NEXUS}/jobs?state=running&limit=500`] = {
    json: { jobs: [{ id: 'job-1', owner: 'flow', state: 'running', started_at: new Date(Date.now() - 5 * 60_000).toISOString(), steps: 3 }], total: 1 },
  };
  expect(await loadJobs()).toMatchObject([{ id: 'job-1', kind: 'job', about: 'Started by flow, 5 minutes ago', asleep: false }]);
});

it('either wake capability on the team is enough', async () => {
  answers[`POST ${HIVE}/authz/check`] = (body) => ({
    json: { allowed: (body as { capability: string }).capability === 'agent:manage', reason: 'x' },
  });
  expect(await mayWake('t1')).toBe(true);
  expect(calls.map((c) => c.body)).toEqual([
    { capability: 'agent:wake', resource: { type: 'team', team: 't1' } },
    { capability: 'agent:manage', resource: { type: 'team', team: 't1' } },
  ]);
  answers[`POST ${HIVE}/authz/check`] = { json: { allowed: false, reason: 'missing_capability' } };
  expect(await mayWake('t1')).toBe(false);
});

const target = (over: Partial<Target> = {}): Target => ({
  id: 'a', kind: 'agent', name: 'A', about: 'Scope', teamId: 't1', vmId: 'vm-a', asleep: false, ...over,
});

it('puts the agent searched for by name first, also when it is asleep', () => {
  const all = [
    ...Array.from({ length: 9 }, (_, i) => target({ id: `x${i}`, name: `Hive Lead ${i + 2}` })),
    target({ id: 'lead', name: 'Hive Lead', asleep: true }),
    target({ id: 'other', name: 'Notes', about: 'Hive lead team' }),
  ];
  const names = findTargets(all, ' hive  LEAD ').map((t) => t.name);
  expect(names.slice(0, 2)).toEqual(['Hive Lead', 'Hive Lead 2']);
  expect(names.at(-1)).toBe('Notes');
  expect(findTargets(all, '').at(-1)!.id).toBe('lead');
});

it('searches 1,200 agents by every word, those awake first', () => {
  const all = Array.from({ length: 1200 }, (_, i) => target({ id: `a${i}`, name: `Agent ${i}`, about: i % 2 ? 'Scope' : 'Flow', asleep: i % 7 === 0 }));
  expect(findTargets(all, '')).toHaveLength(1200);
  expect(findTargets(all, '')[0]!.asleep).toBe(false);
  expect(findTargets(all, 'scope 119').map((t) => t.id).sort()).toEqual(['a1119', 'a119', 'a1191', 'a1193', 'a1195', 'a1197', 'a1199']);
});

describe('lend', () => {
  it('lends to a job or to an agent that is awake at once', async () => {
    await lend('rdev_1', target({ kind: 'job', id: 'job-1' }), { seconds: 1800 });
    expect(lendDevice).toHaveBeenLastCalledWith('rdev_1', { jobId: 'job-1' }, { seconds: 1800 });
    await lend('rdev_1', target(), { seconds: 3600 });
    expect(lendDevice).toHaveBeenLastCalledWith('rdev_1', { vmId: 'vm-a' }, { seconds: 3600 });
    expect(calls).toEqual([]);
  });

  it('wakes a sleeping agent, waits for its new VM, then lends to that', async () => {
    vi.useFakeTimers();
    answers[`POST ${HIVE}/agents/a/wake`] = { status: 202, json: { status: 'waking', agent_id: 'a', nexus_vm_id: 'vm-new', recreated: true } };
    let polls = 0;
    answers[`GET ${NEXUS}/vms/vm-new`] = () => {
      polls += 1;
      if (polls === 1) return { status: 404, json: {} };
      return { json: polls === 2 ? { id: 'vm-new', state: 'created' } : { id: 'vm-new', state: 'running', ip: '10.0.0.2' } };
    };
    const done = lend('rdev_1', target({ asleep: true }), { seconds: 3600 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(lendDevice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    expect(lendDevice).toHaveBeenCalledExactlyOnceWith('rdev_1', { vmId: 'vm-new' }, { seconds: 3600 });
  });

  it('does not lend when waking is refused, fails, takes too long or is cancelled', async () => {
    const asleep = target({ asleep: true });
    const wake = `POST ${HIVE}/agents/a/wake`;
    answers[wake] = { status: 403, json: { status: 'forbidden', error: 'permission denied' } };
    await expect(lend('rdev_1', asleep, { seconds: 3600 })).rejects.toThrow('You may not wake A.');
    answers[wake] = { status: 409, json: { status: 'held', error: 'held by Flow' } };
    await expect(lend('rdev_1', asleep, { seconds: 3600 })).rejects.toThrow('A can’t be woken: held by Flow');

    vi.useFakeTimers();
    answers[wake] = { status: 202, json: { status: 'waking', nexus_vm_id: 'vm-a' } };
    answers[`GET ${NEXUS}/vms/vm-a`] = { json: { id: 'vm-a', state: 'stopped' } };
    const late = expect(lend('rdev_1', asleep, { seconds: 3600 })).rejects.toThrow('A is still starting');
    await vi.advanceTimersByTimeAsync(95_000);
    await late;

    const stop = new AbortController();
    const cancelled = expect(lend('rdev_1', asleep, { seconds: 3600 }, stop.signal)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(100);
    stop.abort();
    await cancelled;
    expect(lendDevice).not.toHaveBeenCalled();
  });
});

describe('texts', () => {
  const lease = (over: Partial<DeviceBridgeLease> = {}): DeviceBridgeLease => ({ lease_id: 'l', lessee: 'scope-lead', ...over });
  const phone = (over: Partial<DeviceBridgeDevice> = {}): DeviceBridgeDevice => ({
    local_id: 'usb:A', kind: 'adb', serial: 'A', label: 'Pixel 5', device_id: 'rdev_1', lease: null, streaming: false,
    last_error: null, busy: false, ...over,
  });

  it('says who has a phone and until when', () => {
    const end = new Date(Date.now() + 1000);
    expect(phoneCaption(phone({ lease: lease({ lent_by: 'kazw', expires_at: end.toISOString() }) }))).toBe(
      `Lent to scope-lead until ${endText(end)}`,
    );
    expect(phoneCaption(phone({ lease: lease() }))).toBe('Leased by scope-lead');
    expect(phoneCaption(phone())).toBe('Not lent to anyone');
    expect(phoneCaption(phone({ streaming: true }))).toBe('In use');
    expect(phoneCaption(phone({ device_id: null }))).toBe('Not shared');
  });

  it('names the agent of a VM once Hive has said', async () => {
    const lent = phone({ lease: lease({ lent_by: 'kazw', lessee: 'hive-service', vm_id: 'vm-named' }) });
    expect(phoneCaption(lent)).toBe('Lent to hive-service');
    answers[`GET ${HIVE}/agents`] = { json: [agent('lead', 'vm-named')] };
    await loadAgents();
    expect(phoneCaption(lent)).toBe('Lent to LEAD');
  });

  it('extends from the current end, without a limit', () => {
    const now = Date.parse('2026-12-24T08:00:00Z');
    const until = (expires_at?: string, seconds = 3600) => extendedEnd(lease({ expires_at }), { seconds }, now)!.toISOString();
    expect(until('2026-12-24T08:30:00Z')).toBe('2026-12-24T09:30:00.000Z');
    expect(until(undefined)).toBe('2026-12-24T09:00:00.000Z');
    expect(until('2027-12-31T07:30:00Z')).toBe('2027-12-31T08:30:00.000Z');
    expect(until(undefined, 1e12)).toBe('9999-12-31T23:59:59.000Z');
    expect(extendedEnd(lease({}), { untilRevoked: true }, now)).toBeUndefined();
  });

  it('follows the clock setting and names another day', () => {
    const now = new Date(2026, 11, 24, 8, 0);
    window.__WORKFORT_HOUR_CYCLE__ = 'h23';
    expect(endText(new Date(2026, 11, 24, 14, 30), now)).toBe('14:30');
    expect(endText(new Date(2027, 0, 1, 14, 30), now)).toMatch(/1.*, 14:30$/);
    window.__WORKFORT_HOUR_CYCLE__ = 'h12';
    expect(endText(new Date(2026, 11, 24, 14, 30), now)).toMatch(/^2:30/);
    delete window.__WORKFORT_HOUR_CYCLE__;
  });

  describe('in the host time zone', () => {
    const at = (iso: string) => new Date(iso);
    const offset = (iso: string, offsetMinutes: number) => ({ fromUtcMs: Date.parse(iso), offsetMinutes });
    beforeEach(() => { window.__WORKFORT_HOUR_CYCLE__ = 'h23'; });
    afterEach(() => {
      delete window.__WORKFORT_HOUR_CYCLE__;
      delete window.__WORKFORT_TIME_ZONE__;
      delete window.__WORKFORT_TIME_ZONE_OFFSETS__;
    });

    it.each([
      ['UTC-6', 'Etc/GMT+6', -360, '19:12'],
      ['UTC-7', 'Etc/GMT+7', -420, '18:12'],
    ])('shows %s, from the offsets or the zone alone', (_name, zone, minutes, want) => {
      const [now, end] = [at('2026-12-27T00:12:26Z'), at('2026-12-27T01:12:26Z')];
      window.__WORKFORT_TIME_ZONE__ = zone;
      expect(endText(end, now)).toBe(want);
      window.__WORKFORT_TIME_ZONE_OFFSETS__ = [offset('2020-01-01T00:00:00Z', minutes)];
      expect(endText(end, now)).toBe(want);
    });

    it('changes day at the host’s midnight', () => {
      window.__WORKFORT_TIME_ZONE__ = 'Etc/GMT+6';
      window.__WORKFORT_TIME_ZONE_OFFSETS__ = [offset('2020-01-01T00:00:00Z', -360)];
      // 05:59Z is 23:59 on the 26th, 06:00Z is midnight.
      expect(endText(at('2026-12-27T05:59:00Z'), at('2026-12-26T23:30:00Z'))).toBe('23:59');
      const next = endText(at('2026-12-27T06:00:00Z'), at('2026-12-27T05:30:00Z'));
      expect(next).toMatch(/Sun.*27.*, 00:00$/);
      expect(endText(at('2026-12-28T05:00:00Z'), at('2026-12-27T06:00:00Z'))).toBe('23:00');
    });

    it('uses the offset at the end of the loan, after a clock change', () => {
      window.__WORKFORT_TIME_ZONE__ = 'Etc/GMT+7';
      window.__WORKFORT_TIME_ZONE_OFFSETS__ = [
        offset('2026-11-01T08:00:00Z', -420), offset('2027-03-14T09:00:00Z', -360),
      ];
      const now = at('2027-03-13T20:00:00Z');
      expect(endText(at('2027-03-13T21:00:00Z'), now)).toBe('14:00');
      expect(endText(at('2027-03-14T21:00:00Z'), now)).toMatch(/Sun.*14.*, 15:00$/);
    });
  });

  it('says how long ago', () => {
    const now = Date.parse('2026-12-24T08:00:00Z');
    expect(minutesAgo('2026-12-24T07:59:50Z', now)).toBe('just now');
    expect(minutesAgo('2026-12-24T07:59:00Z', now)).toBe('1 minute ago');
    expect(minutesAgo('2026-12-24T05:00:00Z', now)).toBe('3 hours ago');
    expect(minutesAgo('', now)).toBe('');
  });
});
