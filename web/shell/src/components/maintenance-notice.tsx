// SPDX-License-Identifier: Apache-2.0
import { For, Show, onCleanup, type Component } from 'solid-js';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { MaintenanceNoticeSeverity, type MaintenanceNotice as Notice } from '@workfort/proto';
import { formatHostDate, isSameHostDay, subscribeTimeSettings } from '@workfort/ui/time';
import { createSyncSignal } from '../lib/sync-signal';
import { voidOn } from '../lib/void-events';
import { dismissMaintenanceNotice, maintenanceNotices } from '../stores/maintenance-notices';
import { refreshServices } from '../stores/services';
import ToastButtons from './toast-buttons';

const day = (at: Date) => formatHostDate(at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const time = (at: Date) => formatHostDate(at, { hour: 'numeric', minute: '2-digit' });

/** When the maintenance is, or else how long the notice is shown, in the reader's time zone. */
export function noticeTime(n: Notice): string {
  const [start, end, expires] = [n.startsAt, n.endsAt, n.expiresAt].map((t) => t && timestampDate(t));
  if (start && end) return `${day(start)} to ${isSameHostDay(start, end) ? time(end) : day(end)}`;
  if (start) return `Starts ${day(start)}`;
  if (end) return `Ends ${day(end)}`;
  return expires ? `Shown until ${day(expires)}` : '';
}

const color = (n: Notice) =>
  n.severity === MaintenanceNoticeSeverity.URGENT ? 'error'
  : n.severity === MaintenanceNoticeSeverity.WARNING ? 'warning'
  : 'info';

/**
 * The most urgent maintenance notice, and how many more there are. What the
 * operator wrote is shown as text and nothing else: no Markdown, no links, and
 * no button but Dismiss. Goes directly inside a `<void-toast-container>`.
 */
const MaintenanceNotice: Component = () => {
  const [settings, setSettings] = createSyncSignal(0);
  onCleanup(subscribeTimeSettings(() => setSettings((n) => n + 1)));
  const more = () => maintenanceNotices().length - 1;
  const dismiss = async (n: Notice) => {
    if (!(await dismissMaintenanceNotice(n))) await refreshServices().catch(() => {});
  };

  return (
    <For each={maintenanceNotices().slice(0, 1)}>
      {(n) => (
        <void-toast
          color={color(n)}
          duration={0}
          data-maintenance-notice={n.id}
          close-on-right-click
          close-on-swipe
          close-on-two-finger-tap
          ref={voidOn('void-toast', 'void-close', () => void dismiss(n))}
        >
          <void-toast-title>{n.title}</void-toast-title>
          <void-toast-description>
            <span class="maintenance-notice__text">{n.body}</span>
            <Show when={(settings(), noticeTime(n))}>
              {(text) => <span class="maintenance-notice__time">{text()}</span>}
            </Show>
            <Show when={more() > 0}>
              <span class="critical-alert__more critical-alert__quiet">
                {more()} more {more() === 1 ? 'notice' : 'notices'}
              </span>
            </Show>
          </void-toast-description>
          <ToastButtons />
        </void-toast>
      )}
    </For>
  );
};

export default MaintenanceNotice;
