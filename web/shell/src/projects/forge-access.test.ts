import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RepoVisibility } from '@workfort/proto';
import { FakeFort, TOKEN } from './fake-fort.fixture';
import { ForgeAccess } from './forge-access';
import { emptyDraft, type Draft } from './model';

const GRANTS = '/combine/api/v1/forge-grants';
const SOURCES = '/combine/api/v1/import-sources';
const fork = (part: Partial<Draft> = {}): Draft =>
  ({ ...emptyDraft(), slug: 'map', teamId: 't1', mode: 'fork', upstreamUrl: 'https://github.com/sea/map', forkUrl: 'https://github.com/ada/map', ...part });
const revoked = (f: FakeFort) => f.calls.filter((c) => c.path.endsWith('/revoke')).map((c) => c.path.split('/').at(-2));

let fort: FakeFort;
let access: ForgeAccess;
beforeEach(() => {
  fort = new FakeFort();
  access = new ForgeAccess('home');
  access.setToken(TOKEN);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url, 'http://fort');
    const a = fort.handle(init.method ?? 'GET', u.pathname.replace('/forts/home/api', ''), u.searchParams, init.body ? JSON.parse(String(init.body)) : undefined);
    return new Response(JSON.stringify(a?.body ?? {}), { status: a?.status ?? 404 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('ForgeAccess', () => {
  it('keeps a grant that still fits, and replaces it when the person gives standing consent', async () => {
    const first = await access.ensure(fork());
    expect((await access.ensure(fork())).grant).toBe(first.grant);
    expect(fort.sent('POST', GRANTS)).toHaveLength(1);
    expect(fort.sent('POST', GRANTS)[0].user_eligibility).toBe('FORGE_GRANT_ELIGIBILITY_OWNER_ONLY');
    await access.ensure(fork({ publication: 'lead', leadsProject: true }));
    expect(fort.sent('POST', GRANTS)[1].user_eligibility).toBe('FORGE_GRANT_ELIGIBILITY_PROJECT_LEADS');
    expect(revoked(fort)).toEqual([first.grant!.grantId]);
  });
  it('needs no access to read a public original, also when the fork is private', async () => {
    for (const visibility of [RepoVisibility.PUBLIC, RepoVisibility.PRIVATE]) {
      fort.visibility.fork = visibility;
      access.setToken(`${TOKEN}${visibility}`);
      expect((await access.ensure(fork())).source).toBeUndefined();
    }
    expect(fort.sent('POST', GRANTS)).toHaveLength(2);
    expect(fort.sent('POST', SOURCES)).toHaveLength(0);
  });
  it('reads an original that isn’t known to be public with the person’s access, and never the fork', async () => {
    for (const upstream of [RepoVisibility.PRIVATE, RepoVisibility.INTERNAL, RepoVisibility.UNSPECIFIED]) {
      fort.visibility.upstream = upstream;
      access.setToken(`${TOKEN}${upstream}`);
      expect((await access.ensure(fork())).source?.importRef).toBeTruthy();
      expect(fort.sent('POST', SOURCES).at(-1)).toMatchObject({ source_url: 'https://github.com/sea/map', team_id: 't1' });
    }
  });
  it('sends the same key again after a lost answer', async () => {
    fort.override[`POST ${GRANTS}`] = () => { delete fort.override[`POST ${GRANTS}`]; return { status: 502, body: {} }; };
    await expect(access.ensure(fork())).rejects.toThrow();
    await access.ensure(fork());
    const [a, b] = fort.sent('POST', GRANTS);
    expect(a.idempotency_key).toBe(b.idempotency_key);
  });
  it('withdraws what a closed wizard made, but not what the setup uses', async () => {
    const d = fork({ mode: 'import', sourceUrl: 'https://github.com/ada/map', sourcePrivate: true });
    const { source } = await access.ensure(d);
    access.abandon();
    expect(access.hasToken).toBe(false);
    expect(fort.calls.at(-1)).toMatchObject({ method: 'DELETE', path: `${SOURCES}/${source!.importRef}` });
    access.setToken(TOKEN);
    await access.ensure(d);
    access.started();
    const before = fort.calls.length;
    access.abandon();
    expect(fort.calls).toHaveLength(before);
    expect(access.hasToken).toBe(false);
  });
});
