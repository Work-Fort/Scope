// SPDX-License-Identifier: Apache-2.0
import { isAndroid, isTauriDesktop, listenTauri } from '../lib/mobile';
import {
  ANDROID_SUDO_CHANGED_EVENT,
  canSignSudo,
  openSudoDevice,
  openSudoJobs,
  openSudoRequests,
  sudoChimed,
  sudoSummary,
  SUDO_CHANGED_EVENT,
  SUDO_CHIME_EVENT,
  type SudoSummary,
} from '../sudo/api';
import { soundHandled, toastSilent } from '../lib/notification-sounds';
import { addBanner, isBannerDismissed, removeBanner } from './banners';

/**
 * Agents' open `sudo` requests (Linux desktop and Android), of this computer and
 * of others. The shell only knows how many there are; a window of its own shows
 * and answers them.
 */
const KEY = 'sudo-requests';
let shown: SudoSummary = { open: 0, notices: 0 };

/** Opens the window with the requests, this device's key, or other machines' fixed jobs. */
export function showSudoWindow(view: 'list' | 'device' | 'jobs'): void {
  if (isAndroid()) window.WorkFortAndroid?.openSudoApprovals?.(view);
  else void { list: openSudoRequests, device: openSudoDevice, jobs: openSudoJobs }[view]();
}

/** Whether this device can sign answers to other machines' requests. */
export async function canSignSudoRequests(): Promise<boolean> {
  if (isAndroid()) return Boolean(window.WorkFortAndroid?.openSudoApprovals);
  // Off Linux there is no such command.
  return isTauriDesktop() && canSignSudo().catch(() => false);
}

export function applySudoSummary(next: SudoSummary): void {
  const before = shown;
  shown = next;
  if (before.open === next.open && before.notices === next.notices) return;
  const more = next.open > before.open || next.notices > before.notices;
  // Closed by the user: only something new brings it back.
  if (isBannerDismissed(KEY) && next.open + next.notices > 0 && !more) return;
  removeBanner(KEY);
  const action = { label: 'Show', onAction: () => showSudoWindow('list') };
  if (next.open > 0) {
    addBanner(
      KEY,
      'warning',
      next.open === 1 ? '1 sudo request is waiting' : `${next.open} sudo requests are waiting`,
      next.open === 1
        ? 'An agent wants to run a command as root.'
        : 'Agents want to run commands as root.',
      'system',
      action,
    );
  } else if (next.notices > 0) {
    addBanner(KEY, 'warning', 'An agent could not be told', 'Its sudo request on this computer has ended.', 'system', action);
  }
}

/**
 * The sound of a new request on the desktop: Flow's, as its own notification
 * about it stays quiet, else one of WorkFort's, which needs no fort. `active`:
 * quiet hours apply, as on Android.
 */
const CHIME = { service: 'flow', urgency: 'active', builtin: '/sounds/tone.wav' } as const;

async function chime(id: number): Promise<void> {
  await sudoChimed(id, await toastSilent(CHIME, soundHandled(CHIME)));
}

/** Follows the requests. On other desktops there is no such command, and nothing shows. */
export function startSudoRequests(): void {
  if (isAndroid()) {
    const read = () => {
      const summary = window.WorkFortAndroid?.getSudoSummary?.();
      if (summary) applySudoSummary(JSON.parse(summary) as SudoSummary);
    };
    window.addEventListener(ANDROID_SUDO_CHANGED_EVENT, read);
    return read();
  }
  if (!isTauriDesktop()) return;
  void listenTauri<number>(SUDO_CHIME_EVENT, (id) => void chime(id).catch(() => {})).catch(() => {});
  void listenTauri<SudoSummary>(SUDO_CHANGED_EVENT, applySudoSummary)
    .then(() => sudoSummary())
    .then((s) => s && applySudoSummary(s))
    .catch(() => {});
}
