import { createSyncSignal } from '../lib/sync-signal';
import {
  APP_UPDATE_EVENT,
  checkForAppUpdate,
  dismissAppUpdate,
  getAppUpdateState,
  isTauriDesktop,
  listenTauri,
  type AppUpdateState,
} from '../lib/mobile';
import { addBanner, banners, removeBanner } from './banners';
import { requestOpenSettings } from './settings-request';

/**
 * Scope Desktop's update state (`app_update.rs`), kept in sync through
 * `APP_UPDATE_EVENT`. `null` in the browser and on Android, which have no
 * update checker.
 */
const [appUpdate, setAppUpdate] = createSyncSignal<AppUpdateState | null>(null);
export { appUpdate };

const BANNER_PREFIX = 'app-update:';

/** Arch / Omarchy install and update command (never a full `-Syu`). */
export const PARU_COMMAND = 'paru -S workfort';

export const bannerKey = (version: string) => `${BANNER_PREFIX}${version}`;

/** Shows the floating update card for an undismissed update, else removes it. */
function syncBanner(state: AppUpdateState | null): void {
  const latest = state?.latest;
  const show = Boolean(state?.update_available && latest && !state.dismissed);
  const keep = show && latest ? bannerKey(latest.version) : undefined;
  for (const b of banners()) {
    if (b.key.startsWith(BANNER_PREFIX) && b.key !== keep) removeBanner(b.key);
  }
  if (!show || !latest || !state) return;
  addBanner(
    bannerKey(latest.version),
    'info',
    `WorkFort ${latest.version} is available`,
    `You have ${state.current_version}. See what's new and how to update in Settings › About.`,
    'system',
    { label: 'View update', onAction: () => requestOpenSettings('about') },
    () => void dismissAppUpdate(latest.version).then(applyState, () => {}),
  );
}

/** Applies a state from Rust (command result or event). */
export function applyState(state: AppUpdateState | null): void {
  setAppUpdate(state);
  syncBanner(state);
}

/**
 * Desktop only: loads the current state and follows its changes. Returns a
 * function that stops listening.
 */
export function startAppUpdates(): () => void {
  if (!isTauriDesktop()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void getAppUpdateState().then(
    (state) => {
      if (!disposed) applyState(state);
    },
    () => {},
  );
  void listenTauri<AppUpdateState>(APP_UPDATE_EVENT, (state) => applyState(state)).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** Settings > About's "Check for updates". Failures stay quiet. */
export async function checkNow(): Promise<void> {
  const before = appUpdate();
  if (before) setAppUpdate({ ...before, checking: true });
  try {
    applyState(await checkForAppUpdate());
  } catch {
    const current = appUpdate();
    if (current) setAppUpdate({ ...current, checking: false, last_error: 'unavailable' });
  }
}

/** Dismisses the card for the latest version (until a newer one is out). */
export async function dismissUpdate(): Promise<void> {
  const version = appUpdate()?.latest?.version;
  if (!version) return;
  try {
    applyState(await dismissAppUpdate(version));
  } catch {
    // Keeps the card; the next state from Rust decides.
  }
}
