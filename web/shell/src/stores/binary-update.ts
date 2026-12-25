import {
  BINARY_UPDATED_EVENT,
  getBinaryUpdated,
  isTauriDesktop,
  listenTauri,
  restartWorkfort,
} from '../lib/mobile';
import { addBanner, removeBanner } from './banners';
import { addToast } from './toasts';

export const BINARY_UPDATED_BANNER = 'binary-updated';

async function restart(): Promise<void> {
  try {
    await restartWorkfort();
  } catch {
    addToast('error', 'WorkFort could not restart. Quit it and open it again to use the new version.');
  }
}

/** Shows the restart banner while an updated binary waits on disk. */
function apply(updated: boolean): void {
  if (!updated) {
    removeBanner(BINARY_UPDATED_BANNER);
    return;
  }
  addBanner(
    BINARY_UPDATED_BANNER,
    'info',
    'WorkFort was updated on disk. Restart to use the new version.',
    undefined,
    'system',
    { label: 'Restart', onAction: () => void restart() },
  );
}

/**
 * Desktop only: offers a restart after an upgrade replaced the running binary
 * (`binary_update.rs`). Returns a function that stops listening.
 */
export function startBinaryUpdates(): () => void {
  if (!isTauriDesktop()) return () => {};
  let disposed = false;
  let heard = false;
  let unlisten: (() => void) | undefined;
  void listenTauri<boolean>(BINARY_UPDATED_EVENT, (updated) => {
    heard = true;
    apply(updated);
  }).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  void getBinaryUpdated().then(
    (updated) => {
      // An event is newer than this answer.
      if (!disposed && !heard) apply(updated);
    },
    () => {},
  );
  return () => {
    disposed = true;
    unlisten?.();
  };
}
