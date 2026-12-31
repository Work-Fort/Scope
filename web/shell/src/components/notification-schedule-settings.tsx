// SPDX-License-Identifier: Apache-2.0
import { Show, type Component } from 'solid-js';
import {
  notificationPrefs,
  notificationSuppressionReason,
  setNotificationsMuted,
  setQuietHours,
} from '../stores/notifications';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';

/**
 * Settings / Notifications: mute everything, or set quiet hours. The bell has
 * the same switches. Changes apply and persist immediately.
 */
const NotificationScheduleSettings: Component = () => (
  <SettingsGroup label="Notifications">
    <void-rows data-schedule-settings>
      <void-row>
        <void-row-text><span>Mute all notifications</span></void-row-text>
        <void-switch
          size="sm"
          aria-label="Mute all notifications"
          prop:checked={notificationPrefs().muted}
          ref={voidOn('void-switch', 'void-change', (e) => setNotificationsMuted(e.detail.checked))}
        />
      </void-row>
      <void-row>
        <void-row-text><span>Quiet hours</span></void-row-text>
        <void-actions>
          <Show when={notificationSuppressionReason() === 'quiet_hours'}>
            <void-badge color="warning">Quiet hours active</void-badge>
          </Show>
          <void-switch
            size="sm"
            aria-label="Quiet hours"
            prop:checked={notificationPrefs().quietHoursEnabled}
            ref={voidOn('void-switch', 'void-change', (e) => setQuietHours(e.detail.checked))}
          />
        </void-actions>
      </void-row>
      <Show when={notificationPrefs().quietHoursEnabled}>
        <void-row>
          <void-row-text><span>From</span></void-row-text>
          <void-input
            type="time"
            aria-label="From"
            prop:value={notificationPrefs().quietStart}
            ref={voidOn('void-input', 'void-change', (e) => setQuietHours(true, e.detail.value, undefined))}
          />
        </void-row>
        <void-row>
          <void-row-text><span>To</span></void-row-text>
          <void-input
            type="time"
            aria-label="To"
            prop:value={notificationPrefs().quietEnd}
            ref={voidOn('void-input', 'void-change', (e) => setQuietHours(true, undefined, e.detail.value))}
          />
        </void-row>
      </Show>
    </void-rows>
  </SettingsGroup>
);

export default NotificationScheduleSettings;
