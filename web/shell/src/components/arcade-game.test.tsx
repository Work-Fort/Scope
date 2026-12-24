import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import type { MemoryHistoryAdapter } from '@solidjs/router';
import { renderAtRoute } from '../test-router';
import ArcadeGame from './arcade-game';
import { WebBundleChannelKind } from '@workfort/proto';
import { BUILDS_PAGE_SIZE, setVisibility, WEB_BUNDLE_CAPABILITY } from '../lib/arcade';
import { APP, BUILDS, COMBINE, FLOW, GAME, MockFort } from '../lib/arcade-game.fixture';
import { MAX_RELEASES } from '../lib/app-release';
import { handleShellWsMessage } from '../stores/services';

const SERVICES = [
  { name: 'combine', label: 'Combine', route: '/combine', ui: true, connected: true, capabilities: [WEB_BUNDLE_CAPABILITY] },
  { name: 'flow', label: 'Flow', route: '/flow', ui: true, connected: true },
];
const PATH = `/forts/home/arcade/${APP.projectId}/${APP.appId}`;

let fort: MockFort;
let dispose: () => void;
let history: MemoryHistoryAdapter;
let sent: { url: string; body: any }[];

const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const click = (el: Element | null | undefined) => {
  if (!el) throw new Error('nothing to click');
  el.dispatchEvent(new CustomEvent('void-click', { detail: {} }));
  flush();
};
const until = (check: () => void) => vi.waitFor(() => { flush(); check(); });
const short = (s: string) => s.slice(0, 10);
const setServices = (data: unknown[]) => { handleShellWsMessage('home', { type: 'services_changed', data }); flush(); };
const mount = () => {
  const root = document.createElement('div');
  document.body.append(root);
  ({ dispose, history } = renderAtRoute(PATH, () => <ArcadeGame />, root, '/arcade/:project/:app'));
  flush();
};
const ready = () => until(() => { expect(all('[data-build]').length).toBeGreaterThan(0); expect(all('[data-release]')).toHaveLength(2); });
const openRelease = async (item: string) => {
  click($(`[data-release="${item}"] [data-action="release"]`));
  await until(() => expect($('[data-compare="next"]')).not.toBeNull());
};
const enabled = (sel: string) => ($(sel) as any).disabled === false;

beforeEach(() => {
  fort = new MockFort();
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (init.method === 'POST') sent.push({ url, body });
    const a = fort.answer(init.method ?? 'GET', url, body);
    return new Response(JSON.stringify(a?.body ?? {}), { status: a?.status ?? 404 });
  }));
  setServices(SERVICES);
});
afterEach(() => {
  dispose();
  setServices([]);
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('Game page', () => {
  it('shows a player the game and nothing about builds', async () => {
    fort.mayBuild = false;
    mount();
    await until(() => expect($('h2')?.textContent).toBe(GAME.launch!.title));
    await until(() => expect(fort.requests.some((r) => r.includes('/builds/'))).toBe(true));
    await new Promise((r) => setTimeout(r, 10));
    flush();
    expect($('[data-action="play"]')).not.toBeNull();
    expect($('[data-builds]')).toBeNull();
    expect($('[data-page-error]')).toBeNull();
    // Neither Flow nor the visibility setting is asked.
    expect(fort.requests.some((r) => r.includes('/flow/') || r.includes('/visibility'))).toBe(false);
    expect(document.body.textContent).not.toMatch(/Promote|Digest|Roll back/);
  });

  it('pages through 1,200 builds on the server and names the live one', async () => {
    mount();
    await ready();
    expect(all('[data-build]')).toHaveLength(BUILDS_PAGE_SIZE);
    const live = $(`[data-build="${BUILDS[4].jobId}"]`)!;
    expect(live.textContent).toContain('Live');
    expect(live.textContent).toContain(short(BUILDS[4].sourceSha));
    expect($(`[data-build="${BUILDS[2].jobId}"]`)!.textContent).toContain('Not live');
    expect($('[data-live="live"]')!.textContent).toContain(short(BUILDS[4].sourceSha));
    click($('[data-builds] [data-action="next"]'));
    await until(() => expect(all('[data-build]')[0].dataset.build).toBe(BUILDS[BUILDS_PAGE_SIZE].jobId));
    expect(all('[data-build]')).toHaveLength(BUILDS_PAGE_SIZE);
    click($('[data-builds] [data-action="previous"]'));
    await until(() => expect(all('[data-build]')[0].dataset.build).toBe(BUILDS[0].jobId));
  });

  it('copies the whole digest', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    mount();
    await ready();
    click(all('[data-build] [data-action="copy"]')[0]);
    await until(() => expect(all('[data-build] [data-action="copy"]')[0].textContent).toBe('Copied'));
    expect(writeText).toHaveBeenCalledWith(BUILDS[0].digest);
  });

  it('plays exactly the chosen build and explains a fort without test play', async () => {
    vi.stubGlobal('open', () => ({ document: document.implementation.createHTMLDocument(), close() {} }));
    const answer = fort.answer.bind(fort);
    fort.answer = (m, url, body) => (body?.app_id && body.digest ? { status: 409, body: { code: 'build_not_available' } } : answer(m, url, body));
    mount();
    await ready();
    click($(`[data-build="${BUILDS[2].jobId}"] [data-action="play-build"]`));
    await until(() => expect($('[data-builds] [data-play-error]')!.textContent).toContain("Test play isn't available on this fort yet"));
    expect(sent.at(-1)!.body).toEqual({ project_id: APP.projectId, app_id: APP.appId, digest: BUILDS[2].digest });
    click($(`[data-build="${BUILDS[4].jobId}"] [data-action="play-build"]`));
    await until(() => expect($('[data-builds] [data-play-error]')!.textContent).toContain('no longer available'));
  });

  it('is unavailable on a fort without web bundles', () => {
    setServices([SERVICES[1]]);
    mount();
    expect($('[data-arcade-unavailable]')).not.toBeNull();
    expect(fort.requests).toEqual([]);
  });

  it('goes back to Arcade', async () => {
    mount();
    await ready();
    click($('[data-action="back"]'));
    await until(() => expect(history.get()).toBe('/forts/home/arcade'));
  });
});

describe('Promote and roll back', () => {
  it('offers nothing when Flow says the user may not approve', async () => {
    fort.mayApprove = false;
    mount();
    await until(() => expect(fort.requests).toContain(`GET ${FLOW}/items`));
    await until(() => expect(all('[data-build]').length).toBeGreaterThan(0));
    expect($('[data-action="release"]')).toBeNull();
  });

  it.each([[403, false], [500, true]])('when Flow answers %i, says it could not ask: %s', async (status, told) => {
    fort.override[`GET ${FLOW}/items`] = { status, body: {} };
    mount();
    await until(() => expect(fort.requests).toContain(`GET ${FLOW}/items`));
    await new Promise((r) => setTimeout(r, 10));
    flush();
    expect(all('[data-build]').length).toBeGreaterThan(0);
    expect($('[data-flow-error]') !== null).toBe(told);
  });

  it('works without Flow', async () => {
    setServices([SERVICES[0]]);
    mount();
    await until(() => expect(all('[data-build]').length).toBeGreaterThan(0));
    expect($('[data-flow-error]')).toBeNull();
    expect($('[data-action="release"]')).toBeNull();
  });

  it('names both builds, approves the frozen target and never writes to Combine', async () => {
    mount();
    await ready();
    expect($('[data-release="wi_promote"] [data-action="release"]')!.textContent).toContain('Promote');
    await openRelease('wi_promote');
    expect($('[data-compare="now"]')!.textContent).toContain(short(BUILDS[4].sourceSha));
    expect($('[data-compare="next"]')!.textContent).toContain(short(BUILDS[0].sourceSha));
    const gate = fort.answer('GET', `${FLOW}/items/wi_promote/gate`)!.body as any;
    click($('[data-action="approve"]'));
    await until(() => expect($('.arcade-game__done')!.textContent).toBe(`Build ${short(BUILDS[0].sourceSha)} is now live on live.`));
    expect($('[data-approve-dialog]')).toBeNull();
    expect(fort.approvals).toEqual([{ item: 'wi_promote', body: { subject_digest: gate.subject.digest } }]);
    expect(sent.map((s) => s.url).filter((u) => u.includes('/promotions'))).toEqual([]);
    await until(() => expect($(`[data-build="${BUILDS[0].jobId}"]`)!.textContent).toContain('Live'));
  });

  it('calls a release of an older build a rollback, wherever it is in the history', async () => {
    mount();
    await ready();
    expect($('[data-release="wi_rollback"] [data-action="release"]')!.textContent).toContain('Roll back');
    await openRelease('wi_rollback');
    expect($('[data-action="approve"]')!.textContent).toContain('Roll back');
    expect($('[data-compare="next"] time')!.getAttribute('datetime')).toBe(BUILDS[700].uploadedAt.toISOString());
  });

  it('reloads after a stale approval, says what changed and needs a new click', async () => {
    mount();
    await ready();
    await openRelease('wi_promote');
    fort.release('live', BUILDS[3]);
    click($('[data-action="approve"]'));
    await until(() => expect($('[data-changes]')).not.toBeNull());
    expect($('[data-changes]')!.textContent).toContain(`Live is now build ${short(BUILDS[3].sourceSha)}`);
    expect($('[data-changes]')!.textContent).toContain(`It was build ${short(BUILDS[4].sourceSha)}`);
    expect($('[data-compare="now"]')!.textContent).toContain(short(BUILDS[3].sourceSha));
    expect(fort.live.live.build).toBe(BUILDS[3]);
    expect(fort.approvals).toHaveLength(1);
    await until(() => expect(enabled('[data-action="approve"]')).toBe(true));
    click($('[data-action="approve"]'));
    await until(() => expect($('[data-approve-dialog]')).toBeNull());
    expect(fort.live.live.build).toBe(BUILDS[0]);
    expect(fort.approvals[1].body).not.toEqual(fort.approvals[0].body);
  });

  it('says so when someone else decided first', async () => {
    mount();
    await ready();
    await openRelease('wi_promote');
    delete fort.waiting.wi_promote;
    click($('[data-action="approve"]'));
    await until(() => expect($('[data-gone]')).not.toBeNull());
    expect($('[data-action="approve"]')).toBeNull();
  });

  it('does not claim a build is live while the gate needs more approvals', async () => {
    mount();
    await ready();
    await openRelease('wi_promote');
    fort.override[`POST ${FLOW}/items/wi_promote/approve`] = { status: 200, body: {} };
    click($('[data-action="approve"]'));
    await until(() => expect($('.arcade-game__done')!.textContent).toContain("isn't live yet"));
  });

  it('keeps the dialog when Combine refused', async () => {
    mount();
    await ready();
    await openRelease('wi_promote');
    fort.override[`POST ${FLOW}/items/wi_promote/approve`] = { status: 502, body: {} };
    click($('[data-action="approve"]'));
    await until(() => expect($('[data-approve-error]')!.textContent).toContain("Combine didn't make the build live"));
    expect(enabled('[data-action="approve"]')).toBe(true);
  });

  it('can not be confirmed while what is live is unknown', async () => {
    mount();
    await ready();
    fort.override[`GET ${COMBINE}/promotions/${APP.projectId}/${APP.appId}/live`] = { status: 404, body: { code: 'not_found' } };
    click($('[data-release="wi_promote"] [data-action="release"]'));
    await until(() => expect($('[data-approve-error]')).not.toBeNull());
    expect($('[data-action="approve"]')).toBeNull();
    expect(fort.approvals).toEqual([]);
  });

  it('asks Flow once, for this game only, and reads no gate', async () => {
    mount();
    await ready();
    expect(fort.searches).toHaveLength(1);
    expect([...fort.searches[0]].sort()).toEqual([
      ['action_kind', 'approval'],
      ['include', 'subject'],
      ['limit', String(MAX_RELEASES)],
      ['needs_my_action', 'true'],
      ['step_type', 'gate'],
      ['subject_action', `app_id:${APP.appId}`],
      ['subject_action', `project_id:${APP.projectId}`],
      ['subject_kind', 'web-bundle-release'],
    ]);
    expect(fort.requests.filter((r) => r.endsWith('/gate'))).toEqual([]);
    expect($('[data-unchecked]')).toBeNull();
  });

  it('says how many approvals were not checked', async () => {
    fort.moreReleases = 1000;
    mount();
    await until(() => expect($('[data-unchecked]')?.textContent).toContain(`${1002 - MAX_RELEASES} items in Flow weren't checked`));
    expect(all('[data-release]')).toHaveLength(MAX_RELEASES);
    expect(fort.requests.filter((r) => r.endsWith('/gate'))).toEqual([]);
  });
});

describe('Who can play', () => {
  const pick = (value: string) => {
    $('void-radio-group')!.dispatchEvent(new CustomEvent('void-change', { detail: { value } }));
    flush();
  };

  it('is offered for the live channel only and saves on Save', async () => {
    mount();
    await until(() => expect($('[data-visibility]')).not.toBeNull());
    expect(all('[data-visibility]').map((e) => e.dataset.visibility)).toEqual(['live']);
    expect(($('void-radio-group') as any).value).toBe('team');
    pick('signed_in');
    expect(fort.visibility.live).toBeUndefined();
    click($('[data-action="save-visibility"]'));
    await until(() => expect($('[data-visibility] [role="status"]')!.textContent).toBe('Saved'));
    expect(sent.at(-1)!.body).toEqual({ project_id: APP.projectId, app_id: APP.appId, channel: 'live', visibility: 'signed_in' });
    expect(($('void-radio-group') as any).value).toBe('signed_in');
  });

  const hidden = async () => {
    mount();
    await ready();
    await until(() => expect(fort.requests.some((r) => r.includes('/visibility/'))).toBe(true));
    await new Promise((r) => setTimeout(r, 10));
    flush();
    expect($('[data-visibility]')).toBeNull();
  };

  it('is hidden when Combine does not answer can_change', async () => {
    fort.canChange = false;
    await hidden();
  });

  it('is hidden when the live channel is a test channel', async () => {
    fort.kinds.live = WebBundleChannelKind.TEST;
    await hidden();
  });

  it('is hidden when Combine sends no kind', async () => {
    fort.kinds = {};
    await hidden();
  });

  it('is hidden for a kind this version does not know', async () => {
    const answer = fort.answer.bind(fort);
    fort.answer = (m, url, body) => {
      const a = answer(m, url, body);
      return a && JSON.parse(JSON.stringify(a).replaceAll('WEB_BUNDLE_CHANNEL_KIND_RELEASE', 'WEB_BUNDLE_CHANNEL_KIND_CANARY'));
    };
    await hidden();
  });

  it('follows the kind and not the name of a channel', async () => {
    fort.kinds = { live: WebBundleChannelKind.TEST, preview: WebBundleChannelKind.RELEASE };
    mount();
    await until(() => expect(all('[data-visibility]').map((e) => e.dataset.visibility)).toEqual(['preview']));
    pick('signed_in');
    click($('[data-action="save-visibility"]'));
    await until(() => expect(fort.visibility).toEqual({ preview: 'signed_in' }));
  });

  it('says so and hides the choice when the channel became a test channel', async () => {
    mount();
    await until(() => expect($('[data-visibility]')).not.toBeNull());
    pick('signed_in');
    fort.kinds.live = WebBundleChannelKind.TEST;
    click($('[data-action="save-visibility"]'));
    await until(() => expect($('[data-test-channel]')!.textContent).toContain('Nothing was saved: live is a test channel'));
    expect($('[data-visibility]')).toBeNull();
    expect($('[data-visibility-error]')).toBeNull();
    expect(fort.visibility).toEqual({});
  });

  it('closes an open channel in the request that makes it a test channel', async () => {
    fort.visibility.live = 'signed_in';
    const now = await setVisibility(COMBINE, APP, 'live', 'signed_in', WebBundleChannelKind.TEST);
    expect(sent.at(-1)!.body).toEqual({
      project_id: APP.projectId, app_id: APP.appId, channel: 'live', visibility: 'team', kind: 'WEB_BUNDLE_CHANNEL_KIND_TEST',
    });
    expect(now).toMatchObject({ visibility: 'team', kind: WebBundleChannelKind.TEST });
    await setVisibility(COMBINE, APP, 'live', 'signed_in', WebBundleChannelKind.RELEASE);
    expect(sent.at(-1)!.body).toMatchObject({ visibility: 'signed_in', kind: 'WEB_BUNDLE_CHANNEL_KIND_RELEASE' });
  });
});
