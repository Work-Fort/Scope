import { dictationState } from './dictation';
import { addBanner, removeBanner } from '../stores/banners';

export interface UpdateAvailableDetail {
  service?: string;
  version?: string;
  ui_hash?: string;
  uiHash?: string;
}

const RELOAD_GUARD_KEY = 'wf-reloaded-ui-hash';
const RECENT_INPUT_WINDOW_MS = 5000;
const AUTO_RELOAD_DELAY_MS = 300;

let installed = false;
let lastUserInputAt = 0;
let reloadTimer: number | undefined;

function isTextControl(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  const type = (el.type || 'text').toLowerCase();
  return type === 'text' || type === 'search' || type === 'url' || type === 'email' || type === 'tel';
}

function isElementVisible(el: Element): boolean {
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
  if (document.querySelector('void-dialog[open], dialog[open]')) return true;

  const controls = document.querySelectorAll('textarea, input');
  for (const el of controls) {
    if (isTextControl(el) && isElementVisible(el) && el.value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function triggerReload(guardToken: string): void {
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, guardToken);
  } catch {
    // Ignore storage errors in restricted webviews.
  }
  window.location.reload();
}

function showUpdateBanner(service: string, version: string, guardToken: string): void {
  const bannerKey = `update:${service}`;
  removeBanner(bannerKey);
  addBanner(
    bannerKey,
    'info',
    `Update ready for ${service}`,
    version
      ? `Version ${version} is available. Reload when ready.`
      : 'A newer UI version is available. Reload when ready.',
    'app',
    {
      label: 'Reload',
      onAction: () => triggerReload(guardToken),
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
    const service = detail?.service?.trim() || 'service';
    const version = detail?.version?.trim() || '';
    const uiHash = detail?.ui_hash?.trim() || detail?.uiHash?.trim() || version || 'latest';
    const guardToken = `${service}:${uiHash}`;

    let alreadyReloaded = false;
    try {
      alreadyReloaded = sessionStorage.getItem(RELOAD_GUARD_KEY) === guardToken;
    } catch {
      alreadyReloaded = false;
    }

    if (!alreadyReloaded && !isShellBusyForReload()) {
      if (reloadTimer !== undefined) {
        window.clearTimeout(reloadTimer);
      }
      reloadTimer = window.setTimeout(() => {
        reloadTimer = undefined;
        if (!isShellBusyForReload()) {
          triggerReload(guardToken);
        } else {
          showUpdateBanner(service, version, guardToken);
        }
      }, AUTO_RELOAD_DELAY_MS);
      return;
    }

    if (reloadTimer !== undefined) {
      window.clearTimeout(reloadTimer);
      reloadTimer = undefined;
    }

    showUpdateBanner(service, version, guardToken);
  });
}
