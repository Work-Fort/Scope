import { isAndroid, isTauri, type TimeZoneOffset } from './mobile';

/**
 * Host display time zone exposed to service remotes (contracts: #scope#4546
 * and #sharkfin#894).
 *
 * The WebView's ICU time-zone rules can lag behind the system tzdata (e.g.
 * America/Edmonton on UTC-6 year-round while WebKitGTK still applies MST).
 * When the two disagree at any time from 2020 to two years ahead, the shell
 * publishes what the desktop `get_host_time_zone` command read from the system:
 * - `window.__WORKFORT_TIME_ZONE_OFFSETS__`: each offset and when it starts,
 *   oldest first. The first also covers everything earlier, the last everything
 *   later;
 * - `window.__WORKFORT_TIME_ZONE__` and `<html data-time-zone>`: the current
 *   offset as a fixed zone (`Etc/GMT+6`, or `+05:30` for non-whole hours), for
 *   remotes that don't read the list;
 * - a `workfort:time-zone` CustomEvent (`detail: { timeZone?, offsets? }`) when
 *   either changes. `{}` with everything cleared means "WebView default".
 *
 * Re-checked hourly and when the window regains focus (DST, zone changes).
 */
const EVENT = 'workfort:time-zone';
const RECHECK_MS = 60 * 60 * 1000;
const DETECT_TIMEOUT_MS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

interface HostTimeZone {
  systemOffsetMinutes: number;
  systemZone?: string | null;
  /** The current system offset as a fixed zone. */
  fixedZone: string;
  /** Never empty. */
  offsets: TimeZoneOffset[];
  /** End of the range `offsets` covers. */
  untilUtcMs: number;
}

interface PublishedTimeZone {
  timeZone: string;
  offsets: TimeZoneOffset[];
}

let applied = '{}';

/** Publishes the zone and offsets (or clears both) and dispatches the event on change. */
export function publishTimeZone(zone: PublishedTimeZone | undefined): void {
  if (zone) {
    window.__WORKFORT_TIME_ZONE__ = zone.timeZone;
    window.__WORKFORT_TIME_ZONE_OFFSETS__ = zone.offsets;
    document.documentElement.dataset.timeZone = zone.timeZone;
  } else {
    delete window.__WORKFORT_TIME_ZONE__;
    delete window.__WORKFORT_TIME_ZONE_OFFSETS__;
    delete document.documentElement.dataset.timeZone;
  }
  const detail = zone ? { timeZone: zone.timeZone, offsets: zone.offsets } : {};
  const next = JSON.stringify(detail);
  if (next === applied) return;
  applied = next;
  window.dispatchEvent(new CustomEvent(EVENT, { detail }));
}

/**
 * Whether the WebView has the system's offset throughout the range. Checks both
 * sides of each system change, and daily in between to find changes that only
 * the WebView has.
 */
function webviewAgrees({ offsets, untilUtcMs }: HostTimeZone): boolean {
  return offsets.every(({ fromUtcMs, offsetMinutes }, i) => {
    const agreesAt = (ms: number) => new Date(ms).getTimezoneOffset() === -offsetMinutes;
    const last = i + 1 < offsets.length ? offsets[i + 1].fromUtcMs - 1 : untilUtcMs;
    for (let ms = fromUtcMs; ms < last; ms += DAY_MS) {
      if (!agreesAt(ms)) return false;
    }
    return agreesAt(last);
  });
}

/** Rejects zones this WebView's `Intl` cannot use (e.g. no offset-string support). */
function usableZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

async function check(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  const host = await invoke<HostTimeZone | null>('get_host_time_zone');
  // `null`: the system offsets are unknown; leave the WebView default.
  publishTimeZone(
    host && !webviewAgrees(host) && usableZone(host.fixedZone)
      ? { timeZone: host.fixedZone, offsets: host.offsets }
      : undefined,
  );
}

let ready: Promise<void> = Promise.resolve();
let installed = false;

/** Starts host time-zone detection (desktop only). Call once at startup. */
export function installTimeZone(): void {
  if (installed || typeof window === 'undefined' || !isTauri() || isAndroid()) return;
  installed = true;
  const run = () => check().catch(() => {});
  ready = Promise.race([run(), new Promise<void>((r) => setTimeout(r, DETECT_TIMEOUT_MS))]);
  setInterval(run, RECHECK_MS);
  window.addEventListener('focus', run);
}

/** Resolves once the host zone is known (or detection timed out). */
export function timeZoneReady(): Promise<void> {
  return ready;
}
