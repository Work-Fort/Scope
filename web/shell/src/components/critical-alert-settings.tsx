import { Show, type Component } from 'solid-js';
import {
  CRITICAL_REPEAT_MAX_SECONDS,
  CRITICAL_REPEAT_STEP_SECONDS,
  notificationPrefs,
  setCriticalFlash,
  setCriticalRepeatSeconds,
  setCriticalWhileMuted,
} from '../stores/notifications';
import { isAndroid } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';

/** Says what the repeat interval does now. */
export function repeatCaption(seconds: number): string {
  if (seconds === 0) return 'Off: a critical alert sounds once. Set 30 seconds or more to repeat it.';
  return `Sounds again every ${seconds} seconds until you open or dismiss the alert. 0 turns this off.`;
}

/**
 * Settings / Notifications: how critical alerts reach the user. Changes apply
 * and persist immediately, on Android also in its notification service.
 */
const CriticalAlertSettings: Component = () => {
  function handleRepeat(e: CustomEvent<{ value: number | null }>) {
    const { value } = e.detail;
    if (value !== null) setCriticalRepeatSeconds(value);
    // A cleared or off-step entry can leave the setting as it was, so no signal
    // fires: write the live value back.
    (e.currentTarget as HTMLElement & { value: number | null }).value = notificationPrefs().criticalRepeatSeconds;
  }

  return (
    <SettingsGroup label="Critical alerts">
      <void-rows data-critical-settings>
        <void-row>
          <void-row-text>
            <span>Allow critical alerts while muted</span>
            <span data-void-type="caption">
              For when all notifications are muted. Quiet hours never hold back a critical alert.
            </span>
          </void-row-text>
          <void-switch
            size="sm"
            aria-label="Allow critical alerts while muted"
            prop:checked={notificationPrefs().criticalWhileMuted}
            ref={voidOn('void-switch', 'void-change', (e) => setCriticalWhileMuted(e.detail.checked))}
          />
        </void-row>
        <void-row>
          <void-row-text>
            <span>Repeat critical alerts every</span>
            <span data-void-type="caption">{repeatCaption(notificationPrefs().criticalRepeatSeconds)}</span>
          </void-row-text>
          <div class="settings-number">
            <void-number-input
              label="Repeat critical alerts every"
              unit="s"
              prop:min={0}
              prop:max={CRITICAL_REPEAT_MAX_SECONDS}
              prop:step={CRITICAL_REPEAT_STEP_SECONDS}
              prop:value={notificationPrefs().criticalRepeatSeconds}
              ref={voidOn('void-number-input', 'void-change', handleRepeat)}
            />
          </div>
        </void-row>
        <Show when={isAndroid()}>
          <void-row>
            <void-row-text>
              <span>Flash the camera light for critical alerts</span>
              <span data-void-type="caption">
                Blinks the light on the back of the phone with each alert, if the phone has one and it is free.
              </span>
            </void-row-text>
            <void-switch
              size="sm"
              aria-label="Flash the camera light for critical alerts"
              prop:checked={notificationPrefs().criticalFlash}
              ref={voidOn('void-switch', 'void-change', (e) => setCriticalFlash(e.detail.checked))}
            />
          </void-row>
        </Show>
      </void-rows>
    </SettingsGroup>
  );
};

export default CriticalAlertSettings;
