import { registeredRemoteEntries } from './remotes';
import { isElementVisible, isTextControl } from './updates';

const REFETCH_TIMEOUT_MS = 3000;
const RETRY_AFTER_MS = 5000;

export interface ForceRefreshOptions {
  /** Override the page reload (tests). Defaults to `window.location.reload()`. */
  reload?: () => void;
}

let running = false;

/**
 * Returns true if a reload would lose work: an MFE marked itself busy, or a
 * visible text field has text. Unlike `isShellBusyForReload()`, recent typing
 * alone does not count, because the user asked for this reload.
 */
export function hasUnsavedWork(): boolean {
  if (document.querySelector('[data-wf-busy="true"]')) return true;
  return [...document.querySelectorAll('textarea, input')].some(
    (el) => isTextControl(el) && isElementVisible(el) && el.value.trim().length > 0,
  );
}

/** Overwrites the HTTP cache entry for `url`. */
async function refetch(url: string, signal: AbortSignal): Promise<void> {
  const res = await fetch(url, { cache: 'reload', signal });
  // Read the whole body so that the browser stores the complete response.
  await res.arrayBuffer();
}

/**
 * Reloads the shell and every MFE. A plain reload can reuse a cached
 * remoteEntry.js, so the page and all registered remote entries are re-fetched
 * past the HTTP cache first. Failed or slow services never block the reload.
 * Calls made while a refresh is running are ignored.
 */
export async function forceRefresh(options: ForceRefreshOptions = {}): Promise<void> {
  if (running) return;
  running = true;

  const controller = new AbortController();
  const urls = [window.location.href, ...registeredRemoteEntries()];
  let timer: number | undefined;
  await Promise.race([
    Promise.allSettled(urls.map((url) => refetch(url, controller.signal))),
    new Promise<void>((resolve) => {
      timer = window.setTimeout(resolve, REFETCH_TIMEOUT_MS);
    }),
  ]);
  window.clearTimeout(timer);
  // A request left hanging could hold the cache entry and stall the reload.
  controller.abort();

  // The page normally goes away here. If it stays (the user declined a
  // beforeunload prompt), allow another attempt.
  window.setTimeout(() => {
    running = false;
  }, RETRY_AFTER_MS);
  (options.reload ?? (() => window.location.reload()))();
}
