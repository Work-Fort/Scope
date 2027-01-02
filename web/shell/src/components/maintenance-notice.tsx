// SPDX-License-Identifier: Apache-2.0
import { For, Show, onCleanup, type Component } from 'solid-js';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { MaintenanceNoticeSeverity, type MaintenanceNotice as Notice } from '@workfort/proto';
import { formatHostDate, hostDateParts, subscribeTimeSettings } from '@workfort/ui/time';
import { createSyncSignal } from '../lib/sync-signal';
import { voidOn } from '../lib/void-events';
import { dismissMaintenanceNotice, maintenanceNotices } from '../stores/maintenance-notices';
import { refreshServices } from '../stores/services';
import ToastButtons from './toast-buttons';

/** Counts the days of the reader's calendar. */
const dayNumber = (at: Date) => {
  const { year, month, day } = hostDateParts(at)!;
  return Date.UTC(year, month - 1, day) / 86_400_000;
};
const time = (at: Date) => formatHostDate(at, { hour: 'numeric', minute: '2-digit' });
const dayAndTime = (at: Date, now: Date) => {
  const days = dayNumber(at) - dayNumber(now);
  const near = days === 0 ? 'today' : days === 1 ? 'tomorrow' : '';
  return near ? `${near}, ${time(at)}` : formatHostDate(at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};

/** When the maintenance is, in the reader's time zone. Empty when the notice doesn't say. */
export function noticeTime(n: Notice, now = new Date()): string {
  const [start, end] = [n.startsAt, n.endsAt].map((t) => t && timestampDate(t));
  if (start && end) {
    const text = `${dayAndTime(start, now)} to ${dayNumber(start) === dayNumber(end) ? time(end) : dayAndTime(end, now)}`;
    return text[0].toUpperCase() + text.slice(1);
  }
  if (start) return `Starts ${dayAndTime(start, now)}`;
  return end ? `Ends ${dayAndTime(end, now)}` : '';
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
  // Written again for another time zone or clock, and as today becomes yesterday.
  const [written, setWritten] = createSyncSignal(0);
  const write = () => setWritten((n) => n + 1);
  onCleanup(subscribeTimeSettings(write));
  const clock = setInterval(write, 30_000);
  onCleanup(() => clearInterval(clock));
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
            <Show when={(written(), noticeTime(n))}>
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
