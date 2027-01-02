// SPDX-License-Identifier: Apache-2.0
/**
 * Security advisories about what this device installed from the fort's app
 * sources (`GET /advisories.json`, `workfort.armory.v1` advisory.proto).
 *
 * The whole public feed is read and compared here: no request ever says what is
 * installed. It is read when the fort opens, when the app comes back and from
 * time to time, whether or not the App Store is open. An advisory only warns; it
 * never stops, changes or removes anything. An install whose digests aren't
 * known matches nothing: that is unknown, and never shown as safe.
 */
import { create } from '@bufbuild/protobuf';
import {
  AdvisoryFeedSchema,
  AdvisoryStatus,
  CatalogSecurityScanSchema,
  GetAppResponseSchema,
  SecurityScanSeverity,
  type AdvisoryFeed,
  type CatalogSecurityScan,
  type SecurityAdvisory,
} from '@workfort/proto';
import { setShellNotices, type ShellNotification } from '../stores/notifications';
import { fetchCatalog, type CatalogApp } from './app-catalog';
import { ADVISORIES_PREFIX, catalogInstalls, type CatalogInstall } from './catalog-installs';
import { installedFrom, listCatalogSources, type CatalogSource } from './catalog-sources';
import { installsPaused, weightOf, type FoundItem } from './security-check';
import { shellStorage } from './shell-storage';
import { createSyncSignal } from './sync-signal';
import { decodeWire } from './wire';

const TIMEOUT_MS = 15_000;
const POLL_MS = 30 * 60_000;
/** Coming back to the app reads the feeds again only if the last time is this long ago. */
const RESUME_MS = 5 * 60_000;

// --- Reading ---

async function getJson(url: URL, cache: RequestCache): Promise<unknown> {
  const res = await fetch(url.href, {
    cache,
    credentials: 'omit',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  return res.json();
}

/**
 * The advisories of the source with the catalog at `catalogUrl`; null when they
 * can't be read, which is never an empty feed. `no-cache` lets the browser ask
 * with the ETag that it has, and use its copy on a 304.
 */
export async function fetchAdvisories(catalogUrl: string): Promise<AdvisoryFeed | null> {
  try {
    const feed = decodeWire(AdvisoryFeedSchema, await getJson(new URL('advisories.json', catalogUrl), 'no-cache'));
    return feed.schemaVersion === 1 ? feed : null;
  } catch {
    return null;
  }
}

/** The digest that an image reference pins, if it does. */
export const imageDigest = (image: string): string | undefined => /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1];

type Digests = Pick<CatalogInstall, 'entry_digest' | 'content_digest'>;

const affects = (a: SecurityAdvisory, of: Digests): boolean =>
  (!!of.entry_digest && a.affectedEntryDigests.includes(of.entry_digest)) ||
  (!!of.content_digest && a.affectedContentDigests.includes(of.content_digest));

// --- What is known of this device's installs ---

/** An advisory about one install, kept on this device. */
export interface InstalledAdvisory {
  /** Pylon's ID of the installed service. */
  service: string;
  source: string;
  entry_id: string;
  advisory_id: string;
  /** The larger one counts: an old cache never replaces a newer one. */
  version: number;
  status: AdvisoryStatus;
  severity: SecurityScanSeverity;
  summary: string;
  /** What was installed when it matched: another release is another question. */
  entry_digest?: string;
  content_digest?: string;
  /** When this device first saw it. */
  seen_at: string;
  /** The notice in the bell was opened or dismissed. */
  read: boolean;
}

const isAdvisory = (v: unknown): v is InstalledAdvisory => {
  const a = v as InstalledAdvisory | null;
  return (
    typeof a === 'object' && a !== null &&
    (['service', 'source', 'entry_id', 'advisory_id', 'summary', 'seen_at'] as const).every((k) => typeof a[k] === 'string') &&
    (['version', 'status', 'severity'] as const).every((k) => typeof a[k] === 'number')
  );
};

function stored(fort: string): InstalledAdvisory[] {
  try {
    const list: unknown = JSON.parse(shellStorage.getItem(ADVISORIES_PREFIX + fort) ?? '[]');
    return Array.isArray(list) ? list.filter(isAdvisory) : [];
  } catch {
    return [];
  }
}

const keyOf = (a: Pick<InstalledAdvisory, 'service' | 'source' | 'entry_id' | 'advisory_id'>) =>
  JSON.stringify([a.service, a.source, a.entry_id, a.advisory_id]);

/** `known` with what `feed` says about `installs`, all from `source`. */
export function applyFeed(
  known: readonly InstalledAdvisory[],
  source: string,
  feed: AdvisoryFeed,
  installs: readonly CatalogInstall[],
  now: string,
): InstalledAdvisory[] {
  const out = new Map(known.map((a) => [keyOf(a), a]));
  for (const install of installs) {
    for (const a of feed.advisories) {
      if (!affects(a, install)) continue;
      const next: InstalledAdvisory = {
        service: install.service,
        source,
        entry_id: a.entryId,
        advisory_id: a.advisoryId,
        version: a.advisoryVersion,
        status: a.status,
        severity: a.severity,
        summary: a.summary,
        entry_digest: install.entry_digest,
        content_digest: install.content_digest,
        seen_at: now,
        read: false,
      };
      const before = out.get(keyOf(next));
      if (before && before.version > next.version) continue;
      // One notice for each advisory and install, however often it changes.
      out.set(keyOf(next), before ? { ...next, seen_at: before.seen_at, read: before.read } : next);
    }
  }
  return [...out.values()];
}

const [state, setState] = createSyncSignal<{ fort: string; list: InstalledAdvisory[]; installs: CatalogInstall[] }>({
  fort: '', list: [], installs: [],
});

const installOf = (a: InstalledAdvisory, installs: readonly CatalogInstall[]) =>
  installs.find((i) => i.service === a.service && i.entry_digest === a.entry_digest && i.content_digest === a.content_digest);

/** The advisories that still count for what is installed in `fort`. Only a withdrawn one doesn't. */
export const installedAdvisories = (fort: string): InstalledAdvisory[] =>
  state().fort === fort ? state().list.filter((a) => a.status !== AdvisoryStatus.WITHDRAWN) : [];

export const isWaived = (a: InstalledAdvisory): boolean => a.status === AdvisoryStatus.WAIVED;
export const advisoryItem = (a: InstalledAdvisory): FoundItem => ({
  weight: weightOf(a.severity), summary: a.summary, where: a.advisory_id,
});

/** Never an ID of the fort's store, whose IDs are positive. */
const noticeId = (index: number) => -1 - index;

function notices(fort: string): { advisory: InstalledAdvisory; notice: ShellNotification }[] {
  const { installs } = state();
  return installedAdvisories(fort)
    .filter((a) => a.severity === SecurityScanSeverity.CRITICAL)
    .map((advisory, i) => {
      const install = installOf(advisory, installs);
      const label = install?.label || install?.name || advisory.entry_id;
      return {
        advisory,
        notice: {
          id: noticeId(i),
          service: 'App Store',
          app: { name: install?.name ?? advisory.entry_id, label, icon_url: install?.icon_url },
          title: `Serious problem in ${label}`,
          body: 'This app is in your Fort. Nothing was removed. Open it to see what was found and what you can do.',
          urgency: 'critical',
          route: `/apps/${encodeURIComponent(install?.id ?? advisory.entry_id)}?source=${encodeURIComponent(advisory.source)}`,
          read: advisory.read,
          created_at: advisory.seen_at,
        },
      };
    });
}

function publish(fort: string, list: InstalledAdvisory[], installs: CatalogInstall[]): void {
  const kept = list.filter((a) => installOf(a, installs));
  try {
    if (kept.length > 0) shellStorage.setItem(ADVISORIES_PREFIX + fort, JSON.stringify(kept));
    else if (shellStorage.getItem(ADVISORIES_PREFIX + fort) !== null) shellStorage.removeItem(ADVISORIES_PREFIX + fort);
  } catch {
    // Storage unavailable: known for this session only.
  }
  setState({ fort, list: kept, installs });
  const shown = notices(fort);
  setShellNotices(shown.map((s) => s.notice), (id) => {
    const key = shown.find((s) => s.notice.id === id)?.advisory;
    const now = state();
    if (!key || now.fort !== fort) return;
    publish(fort, now.list.map((a) => (keyOf(a) === keyOf(key) ? { ...a, read: true } : a)), now.installs);
  });
}

/** What this session knows of `fort`, else what the device kept. */
const known = (fort: string) => (state().fort === fort ? state().list : stored(fort));

/** After an install or a removal: an advisory about something that is gone goes too. */
export function installsChanged(fort: string): void {
  publish(fort, known(fort), catalogInstalls(fort));
}

/** Reads the feeds of the sources that something was installed from. */
export async function checkAdvisories(fort: string, current: () => boolean = () => true): Promise<void> {
  installsChanged(fort);
  const matchable = catalogInstalls(fort).filter((i) => i.entry_digest || i.content_digest);
  if (matchable.length === 0) return;
  const { sources } = await listCatalogSources(fort);
  await Promise.all(
    sources.map(async (source) => {
      const mine = (i: CatalogInstall) => fromSource(i, source);
      if (!matchable.some(mine)) return;
      const feed = await fetchAdvisories(source.url);
      if (!feed || !current()) return;
      // Read again: something can have been installed meanwhile.
      const installs = catalogInstalls(fort);
      publish(fort, applyFeed(known(fort), source.id, feed, installs.filter(mine), new Date().toISOString()), installs);
    }),
  );
}

export const fromSource = (install: CatalogInstall, source: CatalogSource): boolean =>
  install.source_id === source.id || installedFrom(install, source);

/** Counts the watchers, of which only the last one shows notices. */
let watcher = 0;

/** Keeps the advisories of `fort` up to date until the returned function is called. */
export function watchAdvisories(fort: string): () => void {
  const mine = ++watcher;
  let stopped = false;
  let last = 0;
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    last = Date.now();
    // A fort or source that can't be reached: what is known stays, and the next time tries again.
    await checkAdvisories(fort, () => !stopped).catch(() => {});
    running = false;
  };
  const resumed = () => {
    if (document.visibilityState === 'visible' && Date.now() - last >= RESUME_MS) void check();
  };
  const online = () => void check();
  const timer = setInterval(() => void check(), POLL_MS);
  document.addEventListener('visibilitychange', resumed);
  window.addEventListener('online', online);
  void check();
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', resumed);
    window.removeEventListener('online', online);
    // Not while Solid cleans up, and not when another fort's notices are there by now.
    queueMicrotask(() => { if (watcher === mine) setShellNotices([], () => {}); });
  };
}

// --- Right before an install ---

/** What an Armory says about one app now, from its database; null from a source that has only files. */
async function currentEntry(source: CatalogSource, id: string): Promise<{ digest?: string; scan?: CatalogSecurityScan } | null> {
  try {
    const url = new URL(`/api/v1/apps/${encodeURIComponent(id)}`, source.url);
    const app = decodeWire(GetAppResponseSchema, await getJson(url, 'no-store')).app?.app;
    return app?.id === id ? { digest: app.entryDigest, scan: app.securityScan } : null;
  } catch {
    return null;
  }
}

/**
 * The security check that pauses new installs of `app` now, whatever the page
 * showed; undefined when they aren't paused. Rejects when the source can't be
 * asked: then nothing is installed.
 */
export async function pausedNow(app: CatalogApp, source: CatalogSource): Promise<CatalogSecurityScan | undefined> {
  let now = await currentEntry(source, app.id);
  if (!now) {
    const listed = (await fetchCatalog(source.url)).catalog.apps.find((a) => a.id === app.id);
    now = { digest: listed?.entry_digest, scan: listed?.security_scan };
  }
  if (installsPaused(now.scan)) return now.scan;
  if (!app.entry_digest || now.digest === app.entry_digest) return undefined;
  // The source has another release by now, perhaps because of a problem in this one.
  const feed = await fetchAdvisories(source.url);
  const problems = feed?.advisories.filter(
    (a) =>
      a.severity === SecurityScanSeverity.CRITICAL &&
      a.status !== AdvisoryStatus.WAIVED &&
      a.status !== AdvisoryStatus.WITHDRAWN &&
      affects(a, { entry_digest: app.entry_digest, content_digest: imageDigest(app.container.image) }),
  );
  if (!problems?.length) return undefined;
  return create(CatalogSecurityScanSchema, {
    status: 'failed',
    installsPaused: true,
    scannedAt: app.security_scan?.scannedAt,
    findings: problems.map((a) => ({ severity: a.severity, summary: a.summary })),
  });
}
