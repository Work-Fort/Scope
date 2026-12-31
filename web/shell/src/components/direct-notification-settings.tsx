// SPDX-License-Identifier: Apache-2.0
import { Show, type Component } from 'solid-js';
import { notificationPrefs, setDirectNotifications } from '../stores/notifications';
import { androidPushAvailable } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';

const TITLE = 'Direct notifications (skip Google and WorkFort relay)';

/**
 * Settings / Notifications, in Google Play builds: the app's own connection to the fort in place of
 * push messages. Other builds always have that connection.
 */
const DirectNotificationSettings: Component = () => (
  <Show when={androidPushAvailable()}>
    <SettingsGroup label="Direct notifications">
      <void-rows data-direct-notifications>
        <void-row>
          <void-row-text>
            <span>{TITLE}</span>
            <span data-void-type="caption">
              Connect directly to your Fort instead of using Google push or WorkFort relay.
            </span>
          </void-row-text>
          <void-switch
            size="sm"
            aria-label={TITLE}
            prop:checked={notificationPrefs().directNotifications}
            ref={voidOn('void-switch', 'void-change', (e) => setDirectNotifications(e.detail.checked))}
          />
        </void-row>
      </void-rows>
    </SettingsGroup>
    <Show when={notificationPrefs().directNotifications}>
      <void-banner color="warning" data-direct-notifications-warning>
        <void-banner-description>
          Direct mode keeps a persistent connection open to your Fort. It uses more battery, keeps a permanent
          notification in your notification shade, and may require turning off Android battery optimization so alerts
          are not delayed.
        </void-banner-description>
      </void-banner>
    </Show>
  </Show>
);

export default DirectNotificationSettings;
