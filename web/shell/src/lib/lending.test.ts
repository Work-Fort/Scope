// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceBridgeDevice, DeviceBridgeLease } from './mobile';

const { findTargets, loadAgents, phoneCaption } = await import('./lending');
type Target = import('./lending').Target;

const HIVE = '/forts/default/api/hive/v1';
type Answer = { status?: number; json?: unknown };
let answers: Record<string, Answer | ((body: unknown) => Answer)>;

const agent = (id: string, vm: string, team = 't1') => ({
  ID: id, Name: id.toUpperCase(), TeamID: team, NexusVMID: vm, Runtime: 'claude', LeaseExpiresAt: '0001-01-01T00:00:00Z', Roles: null,
});
const TEAMS = { etag: 'x', teams: [{ id: 't1', slug: 'scope', display_name: 'Scope' }, { id: 't2', slug: 'nexus', display_name: '' }] };

beforeEach(() => {
  answers = {
    [`GET ${HIVE}/agents`]: { json: [agent('b', 'vm-b'), agent('a', 'vm-a', 't2'), agent('c', '')] },
    [`GET ${HIVE}/directory/teams`]: { json: TEAMS },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const found = answers[key] ?? { status: 404, json: {} };
    const { status = 200, json } = typeof found === 'function' ? found(body) : found;
    return new Response(JSON.stringify(json), { status });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('loadAgents', () => {
  it('joins agents with their team', async () => {
    const byId = Object.fromEntries((await loadAgents()).map((t) => [t.id, t]));
    expect(byId.b).toEqual({ id: 'b', name: 'B', about: 'Scope', vmId: 'vm-b' });
    expect(byId.a).toMatchObject({ about: 'nexus' });
    // Its VM was removed.
    expect(byId.c).toMatchObject({ vmId: '' });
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
    await expect(loadAgents()).rejects.toThrow('Teams answered with an error (502).');
  });

  it('still lists agents when teams can’t be read', async () => {
    delete answers[`GET ${HIVE}/directory/teams`];
    expect((await loadAgents()).find((t) => t.id === 'a')).toMatchObject({ about: 'a' });
  });
});

const target = (over: Partial<Target> = {}): Target => ({
  id: 'a', name: 'A', about: 'Scope', vmId: 'vm-a', ...over,
});

it('puts the agent searched for by name first', () => {
  const all = [
    ...Array.from({ length: 9 }, (_, i) => target({ id: `x${i}`, name: `Hive Lead ${i + 2}` })),
    target({ id: 'lead', name: 'Hive Lead' }),
    target({ id: 'other', name: 'Notes', about: 'Hive lead team' }),
  ];
  const names = findTargets(all, ' hive  LEAD ').map((t) => t.name);
  expect(names.slice(0, 2)).toEqual(['Hive Lead', 'Hive Lead 2']);
  expect(names.at(-1)).toBe('Notes');
  expect(findTargets(all, '')[0]!.id).toBe('lead');
});

it('searches 1,200 agents by every word', () => {
  const all = Array.from({ length: 1200 }, (_, i) => target({ id: `a${i}`, name: `Agent ${i}`, about: i % 2 ? 'Scope' : 'Flow' }));
  expect(findTargets(all, '')).toHaveLength(1200);
  expect(findTargets(all, 'scope 119').map((t) => t.id).sort()).toEqual(['a1119', 'a119', 'a1191', 'a1193', 'a1195', 'a1197', 'a1199']);
});

describe('phoneCaption', () => {
  const lease = (over: Partial<DeviceBridgeLease> = {}): DeviceBridgeLease => ({ lease_id: 'l', lessee: 'scope-lead', ...over });
  const phone = (over: Partial<DeviceBridgeDevice> = {}): DeviceBridgeDevice => ({
    enabled: true,
    local_id: 'usb:A', kind: 'adb', serial: 'A', label: 'Pixel 5', device_id: 'rdev_1', lease: null, streaming: false,
    last_error: null, busy: false, ...over,
  });

  it('says who is using a phone, and never until when', () => {
    expect(phoneCaption(phone({ lease: lease() }))).toBe('In use by scope-lead');
    expect(phoneCaption(phone({ lease: lease({ lent_by: 'kazw', expires_at: '2099-01-01T00:00:00Z' }) }))).toBe('In use by scope-lead');
    expect(phoneCaption(phone({ lease: lease({ lessee: '' }) }))).toBe('In use');
    expect(phoneCaption(phone({ streaming: true }))).toBe('In use');
    expect(phoneCaption(phone())).toBe('Ready');
    expect(phoneCaption(phone({ device_id: null }))).toBe('Not shared');
  });

  it('names the agent of a VM once Hive has said', async () => {
    const used = phone({ lease: lease({ lessee: 'hive-service', vm_id: 'vm-named' }) });
    expect(phoneCaption(used)).toBe('In use by hive-service');
    answers[`GET ${HIVE}/agents`] = { json: [agent('lead', 'vm-named')] };
    await loadAgents();
    expect(phoneCaption(used)).toBe('In use by LEAD');
  });
});
