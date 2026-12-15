import { dictationState } from './dictation';
import { addBanner, removeBanner } from '../stores/banners';

export interface UpdateAvailableDetail {
  service?: string;
  label?: string;
  version?: string;
  ui_hash?: string;
  uiHash?: string;
}

const RELOAD_GUARD_KEY = 'wf-reloaded-ui-hash';
const RELOAD_GUARDS_KEY = 'wf-reloaded-ui-hashes';
const RECENT_INPUT_WINDOW_MS = 5000;
const AUTO_RELOAD_DELAY_MS = 300;

let installed = false;
let lastUserInputAt = 0;
let reloadTimer: number | undefined;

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

/**
 * Returns true if the user is mid-dictation, recently interacted with an input,
 * has an open modal dialog, or has non-empty unsaved text in a visible input.
 */
export function isShellBusyForReload(): boolean {
  if (dictationState() !== 'idle') return true;
  if (Date.now() - lastUserInputAt < RECENT_INPUT_WINDOW_MS) return true;
  if (document.querySelector('[data-wf-busy="true"], void-dialog[open], dialog[open]')) return true;

  const controls = document.querySelectorAll('textarea, input');
  for (const el of controls) {
    if (isTextControl(el) && isElementVisible(el) && el.value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function readReloadedMap(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(RELOAD_GUARDS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function wasAlreadyReloaded(serviceKey: string, uiHash: string): boolean {
  const guardToken = `${serviceKey}:${uiHash}`;
  try {
    if (sessionStorage.getItem(RELOAD_GUARD_KEY) === guardToken) return true;
  } catch {
    // Ignore storage errors in restricted webviews.
  }
  return readReloadedMap()[serviceKey] === uiHash;
}

function triggerReload(serviceKey: string, uiHash: string): void {
  const guardToken = `${serviceKey}:${uiHash}`;
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, guardToken);
    const next = readReloadedMap();
    next[serviceKey] = uiHash;
    sessionStorage.setItem(RELOAD_GUARDS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors in restricted webviews.
  }
  window.location.reload();
}

function showUpdateBanner(
  serviceKey: string,
  displayLabel: string,
  version: string,
  uiHash: string,
): void {
  const bannerKey = `update:${serviceKey}`;
  removeBanner(bannerKey);
  addBanner(
    bannerKey,
    'info',
    `Update ready for ${displayLabel}`,
    version
      ? `Version ${version} is available. Reload when ready.`
      : 'A newer UI version is available. Reload when ready.',
    'app',
    {
      label: 'Reload',
      onAction: () => triggerReload(serviceKey, uiHash),
    },
  );
}

/**
 * Listens for micro-UI rollout notifications (`workfort:update-available`) and
 * cleanly reloads the host shell when idle, or surfaces a non-intrusive banner
 * with a manual Reload button if the user is typing, dictating, or in a modal.
 */
export function installUpdateHandler(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  const markActivity = () => {
    lastUserInputAt = Date.now();
  };
  document.addEventListener('input', markActivity, true);
  document.addEventListener('keydown', markActivity, true);

  window.addEventListener('workfort:update-available', (ev) => {
    const detail = (ev as CustomEvent<UpdateAvailableDetail>).detail;
    const rawService = detail?.service?.trim() || 'service';
    const serviceKey = rawService.toLowerCase();
    const displayLabel = detail?.label?.trim() || rawService;
    const version = detail?.version?.trim() || '';
    const uiHash = detail?.ui_hash?.trim() || detail?.uiHash?.trim() || version || 'latest';
    const alreadyReloaded = wasAlreadyReloaded(serviceKey, uiHash);

    if (!alreadyReloaded && !isShellBusyForReload()) {
      if (reloadTimer !== undefined) {
        window.clearTimeout(reloadTimer);
      }
      reloadTimer = window.setTimeout(() => {
        reloadTimer = undefined;
        if (!isShellBusyForReload()) {
          triggerReload(serviceKey, uiHash);
        } else {
          showUpdateBanner(serviceKey, displayLabel, version, uiHash);
        }
      }, AUTO_RELOAD_DELAY_MS);
      return;
    }

    if (reloadTimer !== undefined) {
      window.clearTimeout(reloadTimer);
      reloadTimer = undefined;
    }

    showUpdateBanner(serviceKey, displayLabel, version, uiHash);
  });
}
