// SPDX-License-Identifier: Apache-2.0
import { isTauriDesktop, listenTauri } from '../lib/mobile';
import { openSudoRequests, sudoSummary, SUDO_CHANGED_EVENT, type SudoSummary } from '../sudo/api';
import { addBanner, isBannerDismissed, removeBanner } from './banners';

/**
 * Agents' open `sudo` requests on this computer (Linux desktop). The shell only
 * knows how many there are; a window of its own shows and answers them.
 */
const KEY = 'sudo-requests';
let shown: SudoSummary = { open: 0, notices: 0 };

export function applySudoSummary(next: SudoSummary): void {
  const before = shown;
  shown = next;
  if (before.open === next.open && before.notices === next.notices) return;
  const more = next.open > before.open || next.notices > before.notices;
  // Closed by the user: only something new brings it back.
  if (isBannerDismissed(KEY) && next.open + next.notices > 0 && !more) return;
  removeBanner(KEY);
  const action = { label: 'Show', onAction: () => void openSudoRequests() };
  if (next.open > 0) {
    addBanner(
      KEY,
      'warning',
      next.open === 1 ? '1 sudo request is waiting' : `${next.open} sudo requests are waiting`,
      next.open === 1
        ? 'An agent on this computer wants to run a command as root.'
        : 'Agents on this computer want to run commands as root.',
      'system',
      action,
    );
  } else if (next.notices > 0) {
    addBanner(KEY, 'warning', 'An agent could not be told', 'Its sudo request on this computer has ended.', 'system', action);
  }
}

/** Follows the requests. Off Linux there is no such command, and nothing shows. */
export function startSudoRequests(): void {
  if (!isTauriDesktop()) return;
  void listenTauri<SudoSummary>(SUDO_CHANGED_EVENT, applySudoSummary)
    .then(() => sudoSummary())
    .then((s) => s && applySudoSummary(s))
    .catch(() => {});
}
