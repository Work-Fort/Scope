// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkItemRow } from '@workfort/proto';
import { listReleases, readRelease } from './app-release';
import { APP, BUILDS, FLOW, MockFort } from './arcade-game.fixture';

let fort: MockFort;

beforeEach(() => {
  fort = new MockFort();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const a = fort.answer(init.method ?? 'GET', url);
    return new Response(JSON.stringify(a?.body ?? {}), { status: a?.status ?? 404 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const ids = async () => (await listReleases('home', APP)).releases.map((r) => r.itemId);
const detail = (row: WorkItemRow, key: string) => row.subject!.details.find((d) => d.key === key)!;

describe('listReleases', () => {
  it('builds each release from the subject in its row, with one request', async () => {
    const { releases, unchecked } = await listReleases('home', APP);
    expect(fort.requests).toEqual([`GET ${FLOW}/items`]);
    expect(unchecked).toBe(0);
    expect(releases.map((r) => r.itemId)).toEqual(['wi_promote', 'wi_rollback']);
    expect(releases[0]).toMatchObject({
      ...APP, channel: 'live', sourceSha: BUILDS[0].sourceSha, digest: BUILDS[0].digest, priorRevision: 412n,
    });
    // The same release as a refresh of that one item gives.
    expect(await readRelease('home', { id: 'wi_promote', title: releases[0].itemTitle }, APP)).toEqual(releases[0]);
  });

  it('counts the releases that did not fit in the answer', async () => {
    fort.moreReleases = 150;
    const { releases, unchecked } = await listReleases('home', APP);
    expect([releases.length, unchecked]).toEqual([100, 52]);
  });

  it.each<[string, (row: WorkItemRow) => void]>([
    ['no subject', (r) => { r.subject = undefined; }],
    ['another kind', (r) => { r.subject!.kind = 'container-image-deploy'; }],
    ['no ref', (r) => { r.subject!.ref = ''; }],
    ['no digest', (r) => { r.subject!.digest = ''; }],
    ['another destination', (r) => { detail(r, 'destination').value = 'prj_x / app_x'; }],
    ['no channel', (r) => { detail(r, 'channel').value = ''; }],
    ['no artifact digest', (r) => { detail(r, 'artifact_digest').value = ''; }],
    ['no prior revision', (r) => { detail(r, 'expected_prior_revision').value = ''; }],
    ['a prior revision that is no number', (r) => { detail(r, 'expected_prior_revision').value = 'latest'; }],
  ])('leaves out a row with %s', async (_, edit) => {
    fort.editRow = (row) => { if (row.id === 'wi_promote') edit(row); };
    expect(await ids()).toEqual(['wi_rollback']);
    expect(fort.requests).toHaveLength(1);
  });

  it('finds nothing in the unfiltered answer of an older Flow', async () => {
    fort.editRow = (row) => { row.subject = undefined; };
    expect(await listReleases('home', APP)).toEqual({ releases: [], unchecked: 0 });
  });
});

describe('readRelease', () => {
  it('is null when the user may not approve', async () => {
    fort.mayApprove = false;
    expect(await readRelease('home', { id: 'wi_promote', title: '' }, APP)).toBeNull();
  });
});
