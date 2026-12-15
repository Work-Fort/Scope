import { isAndroid, isTauri } from './mobile';

/**
 * Host display time zone exposed to service remotes (contract: #scope#4546).
 *
 * The WebView's ICU time-zone rules can lag behind the system tzdata (e.g.
 * America/Edmonton on UTC-6 year-round while WebKitGTK still applies MST).
 * When the WebView's current UTC offset disagrees with the system's, the
 * desktop `get_host_time_zone` command returns a fixed-offset zone
 * (`Etc/GMT+6`, or `+05:30` for non-whole hours) and the shell publishes it:
 * - `window.__WORKFORT_TIME_ZONE__` and `<html data-time-zone>`;
 * - a `workfort:time-zone` CustomEvent (`detail: { timeZone?: string }`) when it
 *   changes. `{}` with the global and attribute cleared means "WebView default".
 *
 * Re-checked hourly and when the window regains focus (DST, zone changes).
 */
const EVENT = 'workfort:time-zone';
const RECHECK_MS = 60 * 60 * 1000;
const DETECT_TIMEOUT_MS = 500;

interface HostTimeZone {
  systemOffsetMinutes: number;
  systemZone?: string | null;
  displayZone?: string | null;
}

let applied: string | undefined;

/** Publishes `zone` (or clears it) and dispatches the event on change. */
export function publishTimeZone(zone: string | undefined): void {
  if (zone) {
    window.__WORKFORT_TIME_ZONE__ = zone;
    document.documentElement.dataset.timeZone = zone;
  } else {
    delete window.__WORKFORT_TIME_ZONE__;
    delete document.documentElement.dataset.timeZone;
  }
  if (zone === applied) return;
  applied = zone;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: zone ? { timeZone: zone } : {} }));
}

/** Rejects zones this WebView's `Intl` cannot use (e.g. no offset-string support). */
function usableZone(zone: string | null | undefined): string | undefined {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

async function check(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  const host = await invoke<HostTimeZone | null>('get_host_time_zone', {
    webviewOffsetMinutes: new Date().getTimezoneOffset(),
  });
  // `null`: the system offset is unknown; leave the WebView default.
  publishTimeZone(host ? usableZone(host.displayZone) : undefined);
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
