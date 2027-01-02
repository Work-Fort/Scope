import { addBanner, removeBanner } from '../stores/banners';

export interface UpdateAvailableDetail {
  service?: string;
  label?: string;
  version?: string;
  ui_hash?: string;
  uiHash?: string;
}

/** Where `history.state` has the UI hashes that were reloaded for. A reload keeps it; nothing else does. */
const RELOADED_STATE = 'wfReloaded';
const RECENT_INPUT_WINDOW_MS = 5000;
const AUTO_RELOAD_DELAY_MS = 300;
const SETTLED_POLL_MS = 2000;

interface PendingUpdate {
  uiHash: string;
  displayLabel: string;
  version: string;
}

export interface UpdateHandlerOptions {
  /** Override the page reload (tests). Defaults to `window.location.reload()`. */
  reload?: () => void;
}

let installed = false;
let lastUserInputAt = 0;
let reloadTimer: number | undefined;
let pollTimer: number | undefined;
let reloadPage: () => void = () => window.location.reload();
/** Services with an update that has not been applied yet, keyed by service. */
const pending = new Map<string, PendingUpdate>();

export function isTextControl(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  const type = (el.type || 'text').toLowerCase();
  return type === 'text' || type === 'search' || type === 'url' || type === 'email' || type === 'tel';
}

export function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** Yields `root` and every open shadow root reachable from it, depth-first, but none below `except`. */
function* openRoots(root: Document | ShadowRoot, except?: Element): Generator<Document | ShadowRoot> {
  yield root;
  for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot && !except?.contains(el)) yield* openRoots(el.shadowRoot, except);
  }
}

const BUSY_SELECTOR = '[data-wf-busy="true"]';
const OPEN_DIALOG_SELECTOR = 'void-dialog[open], void-drawer[open], dialog[open]';

/** Unsaved work of pages that aren't shown right now, so that no element can say it. */
const kept = new Set<string>();
/** Says whether the page `key`, which was left, keeps unsaved work in memory. */
export function keepsWork(key: string, keeps: boolean): void {
  if (keeps) kept.add(key);
  else kept.delete(key);
}

export interface PendingWorkOptions {
  /** Also count an open dialog or drawer (`void-dialog`, `void-drawer`, `dialog`). */
  dialogs?: boolean;
  /** Leaves out what is in here, such as the search field of the menu that asks. */
  except?: Element;
}

/**
 * Returns true if the light DOM or any open shadow root (e.g. A2UI card fields
 * inside `<void-a2ui-surface>`) holds a `[data-wf-busy="true"]` marker, a
 * visible text control with non-empty text, or (with `dialogs`) an open dialog
 * or drawer. So does work that a page kept when it was left (`keepsWork`).
 */
export function hasPendingWork(doc: Document = document, options: PendingWorkOptions = {}): boolean {
  if (kept.size > 0) return true;
  const selector = options.dialogs ? `${BUSY_SELECTOR}, ${OPEN_DIALOG_SELECTOR}` : BUSY_SELECTOR;
  for (const root of openRoots(doc, options.except)) {
    if (root.querySelector(selector)) return true;
    for (const el of root.querySelectorAll('textarea, input')) {
      if (options.except?.contains(el)) continue;
      if (isTextControl(el) && isElementVisible(el) && el.value.trim().length > 0) return true;
    }
  }
  return false;
}

/**
 * Returns true if the user recently interacted with an input, has an open
 * modal dialog or drawer, or has non-empty unsaved text in a
 * visible input. Open shadow roots are searched too.
 */
export function isShellBusyForReload(): boolean {
  if (Date.now() - lastUserInputAt < RECENT_INPUT_WINDOW_MS) return true;
  return hasPendingWork(document, { dialogs: true });
}

function readReloaded(): Map<string, string> {
  const saved: unknown = typeof window === 'undefined' ? null : window.history.state?.[RELOADED_STATE];
  if (!saved || typeof saved !== 'object') return new Map();
  return new Map(Object.entries(saved).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** UI hash by service that this page, or one it was reloaded from, was reloaded for. */
let reloaded = new Map<string, string>();

/** Leaves them for the page that the reload brings. */
function rememberReloaded(entries: Array<[string, string]>): void {
  if (entries.length === 0) return;
  for (const [serviceKey, uiHash] of entries) reloaded.set(serviceKey, uiHash);
  window.history.replaceState({ ...window.history.state, [RELOADED_STATE]: Object.fromEntries(reloaded) }, '');
}

function stopSettledWatch(): void {
  if (reloadTimer !== undefined) {
    window.clearTimeout(reloadTimer);
    reloadTimer = undefined;
  }
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
  document.removeEventListener('focusout', onSettleHint, true);
  document.removeEventListener('visibilitychange', onSettleHint);
}

/**
 * Records every pending update (and the explicitly requested one) in the
 * dedupe guard, stops all timers/listeners, then reloads.
 */
function triggerReload(serviceKey?: string, uiHash?: string): void {
  const entries: Array<[string, string]> = [...pending].map(([k, p]) => [k, p.uiHash]);
  if (serviceKey && uiHash && pending.get(serviceKey)?.uiHash !== uiHash) {
    entries.push([serviceKey, uiHash]);
  }
  rememberReloaded(entries);
  pending.clear();
  stopSettledWatch();
  reloadPage();
}

/** Reloads if updates are pending and the shell is idle. Returns true if it reloaded. */
function reloadIfSettled(): boolean {
  if (pending.size === 0) {
    stopSettledWatch();
    return false;
  }
  if (isShellBusyForReload()) return false;
  triggerReload();
  return true;
}

function onSettleHint(): void {
  // focusout fires before focus moves on; check after the DOM settles.
  window.setTimeout(reloadIfSettled, 0);
}

function startSettledWatch(): void {
  if (pollTimer !== undefined) return;
  pollTimer = window.setInterval(reloadIfSettled, SETTLED_POLL_MS);
  document.addEventListener('focusout', onSettleHint, true);
  document.addEventListener('visibilitychange', onSettleHint);
}

function showUpdateBanner(
  serviceKey: string,
  displayLabel: string,
  version: string,
  uiHash: string,
  autoReload: boolean,
): void {
  const bannerKey = `update:${serviceKey}`;
  const when = autoReload ? 'It will reload automatically when you are done.' : 'Reload when ready.';
  removeBanner(bannerKey);
  addBanner(
    bannerKey,
    'info',
    `Update ready for ${displayLabel}`,
    version ? `Version ${version} is available. ${when}` : `A newer UI version is available. ${when}`,
    'app',
    {
      label: 'Reload',
      onAction: () => triggerReload(serviceKey, uiHash),
    },
  );
}

function showPendingBanners(): void {
  for (const [serviceKey, p] of pending) {
    showUpdateBanner(serviceKey, p.displayLabel, p.version, p.uiHash, true);
  }
}

/**
 * Listens for micro-UI rollout notifications (`workfort:update-available`).
 * Reloads the host shell right away when idle; otherwise shows a banner with
 * a manual Reload button and keeps re-checking (every 2s and on focusout /
 * visibilitychange) until the shell is settled, then reloads once. Each
 * service/ui_hash pair reloads once: the guard goes along in `history.state`.
 */
export function installUpdateHandler(options: UpdateHandlerOptions = {}): () => void {
  if (installed || typeof window === 'undefined') return () => {};
  installed = true;
  reloaded = readReloaded();
  if (options.reload) reloadPage = options.reload;

  const markActivity = () => {
    lastUserInputAt = Date.now();
  };
  const onUpdate = (ev: Event) => {
    const detail = (ev as CustomEvent<UpdateAvailableDetail>).detail;
    const rawService = detail?.service?.trim() || 'service';
    const serviceKey = rawService.toLowerCase();
    const displayLabel = detail?.label?.trim() || rawService;
    const version = detail?.version?.trim() || '';
    const uiHash = detail?.ui_hash?.trim() || detail?.uiHash?.trim() || version || 'latest';

    if (reloaded.get(serviceKey) === uiHash) {
      // This build was already reloaded for; do not loop. Offer
      // a manual reload only.
      if (pending.get(serviceKey)?.uiHash === uiHash) pending.delete(serviceKey);
      showUpdateBanner(serviceKey, displayLabel, version, uiHash, false);
      return;
    }

    pending.set(serviceKey, { uiHash, displayLabel, version });
    startSettledWatch();

    if (isShellBusyForReload()) {
      if (reloadTimer !== undefined) {
        window.clearTimeout(reloadTimer);
        reloadTimer = undefined;
      }
      showUpdateBanner(serviceKey, displayLabel, version, uiHash, true);
      return;
    }

    if (reloadTimer !== undefined) window.clearTimeout(reloadTimer);
    reloadTimer = window.setTimeout(() => {
      reloadTimer = undefined;
      if (!reloadIfSettled()) showPendingBanners();
    }, AUTO_RELOAD_DELAY_MS);
  };

  document.addEventListener('input', markActivity, true);
  document.addEventListener('keydown', markActivity, true);
  window.addEventListener('workfort:update-available', onUpdate);

  return () => {
    document.removeEventListener('input', markActivity, true);
    document.removeEventListener('keydown', markActivity, true);
    window.removeEventListener('workfort:update-available', onUpdate);
    stopSettledWatch();
    pending.clear();
    lastUserInputAt = 0;
    reloadPage = () => window.location.reload();
    installed = false;
  };
}
