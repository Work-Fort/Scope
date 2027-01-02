// SPDX-License-Identifier: Apache-2.0
/** What answers the notice before a restart: the commands of `go/scope/cmd/scope-desktop/thiscomputer.go`. The app refuses these from any other window. */
import { invokeHost } from '../lib/host';

/** Times are RFC 3339. */
export interface RestartNotice {
  fort_name: string;
  /** The Fort's, as a sentence. */
  reason: string;
  at: string;
  /** Nobody can put it off. */
  urgent: boolean;
  /** The latest time. */
  until?: string;
  /** What "Later…" offers. `hours` is 0 for the latest time. */
  later: { hours: number; until: string }[];
  /** After "Restart now": when it does. */
  restarting?: string;
}

export const RESTART_NOTICE_EVENT = 'workfort://restart-notice';

export const restartNoticeState = () => invokeHost<{ theme: string; notice: RestartNotice | null }>('restart_notice_state');
/** Makes the window as high as its content. */
export const fitRestartNotice = (height: number) => invokeHost<void>('restart_notice_fit', { height });
export const restartLater = (until: string) => invokeHost<void>('restart_notice_later', { until });
/** In a minute, unless it is cancelled. */
export const restartNow = () => invokeHost<void>('restart_notice_now');
export const cancelRestart = () => invokeHost<void>('restart_notice_cancel');
