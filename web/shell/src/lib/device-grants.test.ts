// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeGrants, granteeInfo, grantsSummary, learnNames, loadGrants, saveGrants } from './device-grants';

const HIVE = '/forts/default/api/hive/v1';
const phone = { kind: 'adb', serial: '192.168.1.5:5555', device_id: 'rdev_1' };
const tab = { kind: 'browser', serial: 'tab_1', session_only: true, device_id: 'rdev_t' };
const SESSION = '/forts/default/api/nexus/v1/remote-devices/rdev_t/session-grants';
const agent = (id: string) => ({ kind: 'agent', id });
const URL = `${HIVE}/me/devices/adb/192.168.1.5%3A5555/grants`;
let answers: Record<string, () => Response>;
let calls: Array<{ key: string; body: unknown }>;
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  calls = [];
  answers = {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    calls.push({ key, body: init.body ? JSON.parse(init.body as string) : undefined });
    return (answers[key] ?? json({}, 404))();
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('loadGrants', () => {
  it('reads the list by the phone’s serial', async () => {
    answers[`GET ${URL}`] = json({
      owner: 'kaz', kind: 'adb', serial: phone.serial,
      grants: [
        { kind: 'agent', id: 'a1', created_by: 'kaz', created_at: '2026-12-27T08:00:00Z' },
        { kind: 'team', id: 't1', created_by: 'kaz' },
      ],
    });
    expect(await loadGrants(phone)).toEqual([{ kind: 'agent', id: 'a1' }, { kind: 'team', id: 't1' }]);
  });

  it('takes a missing or null list as nobody', async () => {
    answers[`GET ${URL}`] = json({ kind: 'adb', serial: phone.serial });
    expect(await loadGrants(phone)).toEqual([]);
    answers[`GET ${URL}`] = json({ kind: 'adb', serial: phone.serial, grants: null });
    expect(await loadGrants(phone)).toEqual([]);
  });

  it('says what went wrong', async () => {
    answers[`GET ${URL}`] = json({ detail: 'no token' }, 401);
    await expect(loadGrants(phone)).rejects.toMatchObject({ status: 401, denied: true, message: expect.stringMatching(/signed in/) });
    answers[`GET ${URL}`] = json({ detail: 'OIDC required' }, 403);
    await expect(loadGrants(phone)).rejects.toMatchObject({ status: 403, denied: true, message: expect.stringMatching(/your own account/) });
    answers[`GET ${URL}`] = () => new Response('<html>', { status: 502 });
    await expect(loadGrants(phone)).rejects.toThrow('Teams answered with an error (502).');
    answers[`GET ${URL}`] = json([]);
    await expect(loadGrants(phone)).rejects.toThrow(/can’t be read/);
    answers[`GET ${URL}`] = () => { throw new TypeError('offline'); };
    await expect(loadGrants(phone)).rejects.toThrow('Could not reach the Fort.');
  });
});

describe('saveGrants', () => {
  it('replaces the list and returns Hive’s', async () => {
    answers[`PUT ${URL}`] = json({ grants: [{ kind: 'agent', id: 'a1' }, { kind: 'team', id: 't-resolved' }] });
    const saved = await saveGrants(phone, [{ kind: 'team', id: 't1' }, { kind: 'agent', id: 'a1' }]);
    expect(calls).toEqual([{ key: `PUT ${URL}`, body: { grants: [{ kind: 'team', id: 't1' }, { kind: 'agent', id: 'a1' }] } }]);
    expect(saved).toEqual([{ kind: 'agent', id: 'a1' }, { kind: 'team', id: 't-resolved' }]);
  });

  it('clears an empty list, whatever Hive answers with', async () => {
    answers[`DELETE ${URL}`] = () => new Response(null, { status: 204 });
    expect(await saveGrants(phone, [])).toEqual([]);
    answers[`DELETE ${URL}`] = json({ kind: 'adb' });
    expect(await saveGrants(phone, [])).toEqual([]);
    expect(calls).toEqual([{ key: `DELETE ${URL}`, body: undefined }, { key: `DELETE ${URL}`, body: undefined }]);
  });

  it('passes on Hive’s reason', async () => {
    answers[`PUT ${URL}`] = json({ title: 'Unprocessable Entity', detail: 'no such agent: a1' }, 422);
    await expect(saveGrants(phone, [{ kind: 'agent', id: 'a1' }])).rejects.toThrow('no such agent: a1');
    answers[`DELETE ${URL}`] = json({}, 403);
    await expect(saveGrants(phone, [])).rejects.toMatchObject({ status: 403 });
  });
});

describe('names', () => {
  it('names agents and teams, asks once at a time, and keeps the IDs of the others', async () => {
    answers[`GET ${HIVE}/agents`] = json([{ ID: 'a1', Name: 'Scope Dev', TeamID: 't1' }]);
    answers[`GET ${HIVE}/directory/teams`] = json({ etag: '1', teams: [{ id: 't1', slug: 'scope', display_name: 'Scope' }] });
    const both = [learnNames(), learnNames()];
    await Promise.all(both);
    expect(calls.filter((c) => c.key === `GET ${HIVE}/agents`)).toHaveLength(1);
    expect(granteeInfo({ kind: 'agent', id: 'a1' })).toEqual({ kind: 'agent', id: 'a1', name: 'Scope Dev', about: 'Scope' });
    // The same ID as another kind is somebody else.
    expect(granteeInfo({ kind: 'team', id: 'a1' }).name).toBe('a1');
    expect(grantsSummary([])).toBe('Only you');
    expect(grantsSummary([agent('a1')])).toBe('Scope Dev');
    expect(grantsSummary([{ kind: 'team', id: 't1' }, agent('gone')])).toBe('Scope, +1');
    expect(grantsSummary([agent('gone'), ...Array.from({ length: 1200 }, (_, i) => agent(`x${i}`))])).toBe('gone, +1,200');
  });
});

describe('a device whose serial is made up for one share', () => {
  it('has its list in Nexus, and never one in Hive', async () => {
    answers[`GET ${SESSION}`] = json({ grants: [agent('a1')] });
    answers[`PUT ${SESSION}`] = json({ grants: [] });
    expect(await loadGrants(tab)).toEqual([agent('a1')]);
    // An empty list is a list as well: there is no DELETE.
    expect(await saveGrants(tab, [])).toEqual([]);
    expect(calls.map((c) => c.key)).toEqual([`GET ${SESSION}`, `PUT ${SESSION}`]);
  });

  it('can’t be asked about before the fort knows it, and names the service that refuses', async () => {
    await expect(loadGrants({ ...tab, device_id: null })).rejects.toThrow('Could not reach the Fort.');
    expect(calls).toEqual([]);
    answers[`GET ${SESSION}`] = () => new Response('', { status: 502 });
    await expect(loadGrants(tab)).rejects.toThrow('Compute answered with an error (502).');
  });
});

describe('changeGrants', () => {
  const body = () => (calls.at(-1)!.body as { grants: unknown }).grants;
  const echo = (key: string) => { answers[`PUT ${key}`] = () => new Response(JSON.stringify(calls.at(-1)!.body)); };

  it('adds to the list as it is now, and shows the new ones first', async () => {
    // Somebody else added a9 and took a2 away meanwhile.
    answers[`GET ${URL}`] = json({ grants: [agent('a9'), agent('a1')] });
    echo(URL);
    expect(await changeGrants(phone, 'add', [agent('a3'), agent('a1')], [agent('a2'), agent('a1')])).toEqual([agent('a3'), agent('a1'), agent('a9')]);
  });

  it('removes only those, and clears the list with the last one', async () => {
    answers[`GET ${URL}`] = json({ grants: [agent('a1'), { kind: 'team', id: 'a1' }] });
    echo(URL);
    expect(await changeGrants(phone, 'remove', [agent('a1')], [agent('a1')])).toEqual([{ kind: 'team', id: 'a1' }]);
    answers[`GET ${URL}`] = json({ grants: [agent('a1')] });
    answers[`DELETE ${URL}`] = () => new Response(null, { status: 204 });
    expect(await changeGrants(phone, 'remove', [agent('a1')], [agent('a1')])).toEqual([]);
  });

  it('has no limit of its own', async () => {
    answers[`GET ${URL}`] = json({ grants: [] });
    echo(URL);
    const many = Array.from({ length: 1212 }, (_, i) => agent(`a${i}`));
    expect(await changeGrants(phone, 'add', many, [])).toEqual(many);
    expect(body()).toHaveLength(1212);
  });

  describe('notices to agents', () => {
    const team = { kind: 'team', id: 't1' };
    const sent = async (...[change, grantees, options]: [change: 'add' | 'remove', grantees: typeof team[], options?: { bulk?: boolean }]) => {
      answers[`GET ${SESSION}`] = json({ grants: [agent('a1'), team] });
      echo(SESSION);
      await changeGrants(tab, change, grantees, [], options);
      return calls.at(-1);
    };

    it('asks Nexus to tell agents that are added one by one', async () => {
      expect(await sent('add', [agent('a2')])).toEqual({
        key: `PUT ${SESSION}`, body: { grants: [agent('a2'), agent('a1'), team], notify_direct: true },
      });
      expect((await sent('add', [agent('a2'), agent('a3')]))!.body).toHaveProperty('notify_direct', true);
    });

    it.each<[string, Parameters<typeof sent>]>([
      ['a team', ['add', [{ kind: 'team', id: 't2' }]]],
      ['a team along with an agent', ['add', [agent('a2'), { kind: 'team', id: 't2' }]]],
      ['“Select all”, even of one agent', ['add', [agent('a2')], { bulk: true }]],
      ['a removal', ['remove', [agent('a1')]]],
      ['a removal of everyone', ['remove', [agent('a1'), team]]],
    ])('asks for none for %s', async (_, args) => {
      const call = await sent(...args);
      expect(call!.key).toBe(`PUT ${SESSION}`);
      expect(call!.body).not.toHaveProperty('notify_direct');
    });

    it('never sends Hive the field', async () => {
      answers[`GET ${URL}`] = json({ grants: [] });
      echo(URL);
      await changeGrants(phone, 'add', [agent('a2')], []);
      expect(calls.at(-1)).toEqual({ key: `PUT ${URL}`, body: { grants: [agent('a2')] } });
    });
  });

  it('saves nothing when the list can’t be read', async () => {
    answers[`GET ${URL}`] = json({}, 500);
    await expect(changeGrants(phone, 'remove', [agent('a1')], [agent('a1')])).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});
