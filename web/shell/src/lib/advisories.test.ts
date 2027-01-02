import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canMarkAllRead, criticalNotifications, markAllRead, markNotificationRead, notifications, unreadCount } from '../stores/notifications';
import { checkAdvisories, fetchAdvisories, installedAdvisories, installsChanged, pausedNow, watchAdvisories } from './advisories';
import { parseCatalog } from './app-catalog';
import { catalogOf, exampleApp } from './app-catalog.fixture';
import { catalogInstalls, clearCatalogInstalls, forgetCatalogInstall, recordCatalogInstall, type CatalogInstall } from './catalog-installs';
import { savedSettings } from './saved-settings.fixture';
import { DIGEST, SCANS, advisory, feedOf } from './security-check.fixture';

const SOURCE = { id: 'src_1', name: 'Company', url: 'https://apps.example/store/catalog.json' };
const FEED = 'https://apps.example/store/advisories.json';
const ENTRY = 'https://apps.example/api/v1/apps/example-app';

const install = (over: Partial<CatalogInstall> = {}): CatalogInstall => ({
  service: 'svc_1', catalog: SOURCE.url, id: 'example-app', name: 'example-app', source_id: SOURCE.id, entry_digest: DIGEST.one, label: 'Example App', ...over,
});

/** What each address answers; anything else is a 404. */
let answers: Record<string, unknown>;
let requests: { url: string; init: RequestInit }[];
let fort: string;
let n = 0;

beforeEach(() => {
  fort = `fort-${++n}`; // the module keeps what it knows of the last fort
  requests = [];
  answers = { [`/forts/${fort}/api/catalog-sources`]: { catalog_sources: [SOURCE] } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    requests.push({ url, init });
    if (answers[url] === 'offline') throw new TypeError('offline');
    return url in answers ? new Response(JSON.stringify(answers[url])) : new Response('no', { status: 404 });
  }));
});
afterEach(() => {
  clearCatalogInstalls(fort);
  installsChanged(fort);
  savedSettings.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const titles = () => notifications().map((x) => x.title);

describe('TestAdvisoryLocalMatchNoInventory', () => {
  it('matches the installed release here, and no request says what is installed', async () => {
    recordCatalogInstall(fort, install());
    answers[FEED] = feedOf(advisory({ affected_entry_digests: [DIGEST.two] }), advisory({ advisory_id: 'CVE-2', fixed_version: '0.2.0', status: 'ADVISORY_STATUS_RESOLVED' }));
    await checkAdvisories(fort);
    // The fixed release doesn't end the warning about the old one that is installed.
    expect(installedAdvisories(fort).map((a) => a.advisory_id)).toEqual(['CVE-2']);
    expect(notifications()[0]).toMatchObject({
      title: 'Serious problem in Example App', service: 'App Store', urgency: 'critical', read: false, route: '/apps/example-app?source=src_1',
      body: 'This app is in your Fort. Nothing was removed. Open it to see what was found and what you can do.',
    });
    expect(requests.map((r) => r.url)).toEqual([`/forts/${fort}/api/catalog-sources`, FEED]);
    const sent = requests[1]!.init;
    expect([sent.method, sent.body, sent.credentials, sent.cache]).toEqual([undefined, undefined, 'omit', 'no-cache']);
    expect(catalogInstalls(fort)).toHaveLength(1);
  });

  it('matches by the image, and only for the source that serves the feed', async () => {
    recordCatalogInstall(fort, install({ entry_digest: undefined, content_digest: DIGEST.image }));
    recordCatalogInstall(fort, install({ service: 'svc_2', catalog: 'https://other.example/catalog.json', source_id: 'src_2' }));
    answers[FEED] = feedOf(advisory({ affected_content_digests: [DIGEST.image] }));
    await checkAdvisories(fort);
    expect(installedAdvisories(fort).map((a) => a.service)).toEqual(['svc_1']);
  });

  it('warns once for each advisory and install, also after a restart of the app and a change', async () => {
    recordCatalogInstall(fort, install());
    answers[FEED] = feedOf(advisory());
    await checkAdvisories(fort);
    await checkAdvisories(fort);
    expect([titles().length, unreadCount(), criticalNotifications().length, canMarkAllRead()]).toEqual([1, 1, 0, false]);
    markAllRead(); // a critical one is read one by one
    expect(unreadCount()).toBe(1);
    markNotificationRead(notifications()[0]!.id);
    expect([unreadCount(), notifications()[0]!.read]).toEqual([0, true]);
    installsChanged('another-fort'); // as a restart: only the saved settings know it now
    answers[FEED] = feedOf(advisory({ advisory_version: 2, summary: 'Changed' }));
    await checkAdvisories(fort);
    expect([unreadCount(), titles().length, installedAdvisories(fort)[0]!.summary]).toEqual([0, 1, 'Changed']);
  });

  it('ignores an older version, and ends only with a withdrawn one', async () => {
    recordCatalogInstall(fort, install());
    for (const [version, status, shown] of [[2, 'ACTIVE', 1], [1, 'WITHDRAWN', 1], [3, 'WAIVED', 1], [4, 'SOMETHING_NEW', 1], [5, 'WITHDRAWN', 0], [4, 'ACTIVE', 0]] as const) {
      answers[FEED] = feedOf(advisory({ advisory_version: version, status: `ADVISORY_STATUS_${status}` }));
      await checkAdvisories(fort);
      expect(installedAdvisories(fort), `${version} ${status}`).toHaveLength(shown);
    }
  });

  it('keeps what it knows when the feed is gone, broken or of another schema', async () => {
    recordCatalogInstall(fort, install());
    answers[FEED] = feedOf(advisory());
    await checkAdvisories(fort);
    for (const broken of [undefined, 'offline', [], { schema_version: 2, advisories: [] }, { schema_version: 1, advisories: 5 }]) {
      if (broken === undefined) delete answers[FEED];
      else answers[FEED] = broken;
      await checkAdvisories(fort);
      expect(titles()).toHaveLength(1);
    }
    expect(await fetchAdvisories(SOURCE.url)).toBeNull();
  });

  it('an install of unknown origin matches nothing, and its feed is not read', async () => {
    recordCatalogInstall(fort, { service: 'svc_1', catalog: SOURCE.url, id: 'example-app', name: 'example-app' });
    answers[FEED] = feedOf(advisory());
    await checkAdvisories(fort);
    expect([requests, installedAdvisories(fort)]).toEqual([[], []]);
  });

  it('forgets one that was removed or replaced by another release', async () => {
    answers[FEED] = feedOf(advisory());
    for (const change of [() => forgetCatalogInstall(fort, 'svc_1'), () => recordCatalogInstall(fort, install({ entry_digest: DIGEST.two }))]) {
      recordCatalogInstall(fort, install());
      await checkAdvisories(fort);
      expect(titles()).toHaveLength(1);
      change();
      installsChanged(fort);
      expect([titles(), unreadCount()]).toEqual([[], 0]);
    }
  });

  it('reads the feed on start, when online again, on return and from time to time', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
    const reads = () => requests.filter((r) => r.url === FEED).length;
    recordCatalogInstall(fort, install());
    answers[FEED] = feedOf();
    const stop = watchAdvisories(fort);
    await settle();
    expect(reads()).toBe(1);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(reads()).toBe(1); // just read
    vi.setSystemTime(Date.now() + 10 * 60_000);
    answers[FEED] = feedOf(advisory());
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect([reads(), titles()]).toEqual([2, ['Serious problem in Example App']]);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(reads()).toBe(3);
    vi.advanceTimersByTime(31 * 60_000);
    await settle();
    expect(reads()).toBe(4);
    stop();
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(31 * 60_000);
    await settle();
    expect([reads(), titles()]).toEqual([4, []]);
  });
});

describe('another fort', () => {
  it('has none of the last one’s notices', async () => {
    recordCatalogInstall(fort, install());
    answers[FEED] = feedOf(advisory());
    await checkAdvisories(fort);
    expect(titles()).toHaveLength(1);
    const first = watchAdvisories(fort);
    first();
    const second = watchAdvisories('another-fort');
    await new Promise((r) => setTimeout(r, 0));
    expect(titles()).toEqual([]);
    second();
  });
});

describe('TestPausedCatalogInstall: what the source says right before an install', () => {
  const listed = (scan?: unknown, entry_digest = DIGEST.one) => ({ ...exampleApp(), entry_digest, security_scan: scan });
  const app = parseCatalog(catalogOf([listed(SCANS.passed)])).catalog.apps[0]!;

  it('asks an Armory for the app, past every cache', async () => {
    answers[ENTRY] = { app: { app: listed(SCANS.problem) } };
    expect(await pausedNow(app, SOURCE)).toMatchObject({ installsPaused: true });
    expect(requests.map((r) => [r.url, r.init.cache])).toEqual([[ENTRY, 'no-store']]);
    for (const scan of [SCANS.passed, SCANS.allowed, SCANS.high, SCANS.unfinished, undefined]) {
      answers[ENTRY] = { app: { app: listed(scan) } };
      expect(await pausedNow(app, SOURCE)).toBeUndefined();
    }
  });

  it('reads the catalog again of a source that has only files, and refuses without any answer', async () => {
    answers[SOURCE.url] = catalogOf([listed(SCANS.problem)]);
    expect(await pausedNow(app, SOURCE)).toMatchObject({ installsPaused: true });
    answers[SOURCE.url] = catalogOf([listed()]);
    expect(await pausedNow(app, SOURCE)).toBeUndefined();
    answers[SOURCE.url] = 'offline';
    await expect(pausedNow(app, SOURCE)).rejects.toThrow('Could not reach');
  });

  it('also pauses an old page’s release that was replaced because of its problem', async () => {
    answers[ENTRY] = { app: { app: listed(SCANS.passed, DIGEST.two) } };
    expect(await pausedNow(app, SOURCE)).toBeUndefined();
    answers[FEED] = feedOf(advisory({ status: 'ADVISORY_STATUS_RESOLVED', fixed_version: '0.2.0' }));
    expect(await pausedNow(app, SOURCE)).toMatchObject({ installsPaused: true });
    answers[FEED] = feedOf(advisory({ status: 'ADVISORY_STATUS_WAIVED' }));
    expect(await pausedNow(app, SOURCE)).toBeUndefined();
  });
});
