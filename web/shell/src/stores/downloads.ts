import { createSyncSignal } from '../lib/sync-signal';
import {
  MEDIA_DOWNLOAD_EVENT,
  cancelMediaDownload,
  dismissMediaDownload,
  listMediaDownloads,
  listenTauri,
  retryMediaDownload,
  revealMediaDownload,
  showsMediaDownloads,
  type MediaDownload,
  type MediaDownloads,
} from '../lib/mobile';
import { addToast } from './toasts';

/**
 * The desktop or iOS app's running and recent downloads, newest first, as Rust
 * (`media_download/in_app.rs`) keeps them. Always empty in the browser and on
 * Android, which show downloads themselves.
 */
const [downloads, setDownloads] = createSyncSignal<MediaDownload[]>([]);
export { downloads };

let revision = -1;

/** Takes a list from Rust, unless a newer one is here already. */
export function applyDownloads(next: MediaDownloads | null): void {
  if (!next || next.revision <= revision) return;
  revision = next.revision;
  setDownloads(next.downloads);
}

/** Forgets the downloads (tests). */
export function resetDownloads(): void {
  revision = -1;
  setDownloads([]);
}

/** Desktop and iOS: follows the downloads. Returns a function that stops listening. */
export function startDownloads(): () => void {
  if (!showsMediaDownloads()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listenTauri<MediaDownloads>(MEDIA_DOWNLOAD_EVENT, (next) => {
    if (!disposed) applyDownloads(next);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    // Only then the list, so that no change falls in between.
    .catch(() => {})
    .then(() => listMediaDownloads())
    .then(
      (list) => {
        if (!disposed) applyDownloads(list);
      },
      () => {},
    );
  return () => {
    disposed = true;
    unlisten?.();
  };
}

// The list changes by the event that follows, so these only report failures.

const report = (message: string) => () => {
  addToast('error', message);
};

export const cancelDownload = (id: number): Promise<unknown> =>
  cancelMediaDownload(id).catch(report('Could not cancel the download'));

export const dismissDownload = (id: number): Promise<unknown> =>
  dismissMediaDownload(id).catch(report('Could not remove the download from the list'));

export const retryDownload = (id: number): Promise<unknown> =>
  retryMediaDownload(id).then((started) => {
    if (!started) addToast('error', 'This download can’t be retried. Open the file’s link again.');
  }, report('Could not retry the download'));

export const revealDownload = (id: number): Promise<unknown> =>
  revealMediaDownload(id).catch((e: unknown) => {
    addToast('error', typeof e === 'string' ? e : 'Could not open the folder');
  });

/** Takes every ended download off the list. */
export const clearEndedDownloads = (): Promise<unknown> =>
  Promise.all(downloads().filter((d) => d.state !== 'running').map((d) => dismissDownload(d.id)));
