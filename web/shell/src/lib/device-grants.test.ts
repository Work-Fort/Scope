// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { granteeInfo, grantsCaption, learnNames, loadGrants, saveGrants } from './device-grants';

const HIVE = '/forts/default/api/hive/v1';
const phone = { kind: 'adb', serial: '192.168.1.5:5555' };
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
    const all = [{ kind: 'agent', id: 'a1' }, { kind: 'team', id: 't1' }, { kind: 'agent', id: 'gone' }];
    expect(grantsCaption(all)).toBe('Scope Dev, Scope (team), gone');
    expect(grantsCaption([...all, { kind: 'agent', id: 'x' }, { kind: 'agent', id: 'y' }])).toBe('Scope Dev, Scope (team), gone and 2 more');
    expect(grantsCaption([])).toMatch(/^None/);
  });
});
