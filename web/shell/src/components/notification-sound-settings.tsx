import { For, Show, type Component } from 'solid-js';
import { services } from '../stores/services';
import { addToast } from '../stores/toasts';
import {
  appSoundMode,
  playNotificationSound,
  sanitizeNotificationSounds,
  setAppSoundMode,
  type AppSoundMode,
} from '../lib/notification-sounds';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';
import type { ServiceInfo } from '../lib/api';

const hasAppSound = (s: ServiceInfo) => Object.keys(sanitizeNotificationSounds(s.notification_sounds)).length > 0;

/** Apps that can notify: they stream notifications or declare their own sounds. */
export function notifyingApps(list: readonly ServiceInfo[]): ServiceInfo[] {
  return list
    .filter((s) => s.enabled && (s.notification_path || hasAppSound(s)))
    .sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name));
}

/** The mode a row shows: an app without its own sound plays the system sound. */
export function shownMode(mode: AppSoundMode, appSound: boolean): AppSoundMode {
  return mode === 'app' && !appSound ? 'system' : mode;
}

/** The key to preview: `default`, else `urgent`, else the first declared key. */
export function previewKey(s: ServiceInfo): string | undefined {
  const sounds = sanitizeNotificationSounds(s.notification_sounds);
  if (sounds.default) return 'default';
  if (sounds.urgent) return 'urgent';
  return Object.keys(sounds)[0];
}

/**
 * Settings / Notifications: per-app notification sound (App sound, System
 * default or Muted) with a preview. Changes apply and persist immediately.
 */
const NotificationSoundSettings: Component = () => {
  const apps = () => notifyingApps(services());

  async function preview(s: ServiceInfo) {
    const outcome = await playNotificationSound({ service: s.name, sound: previewKey(s), preview: true });
    if (outcome !== 'played') {
      addToast('warning', `Could not play the ${s.label || s.name} sound; the system sound is used instead.`);
    }
  }

  return (
    <SettingsGroup label="Notification sound">
      <void-rows>
        <Show
          when={apps().length > 0}
          fallback={
            <void-row>
              <void-row-text>
                <span>No apps send notifications</span>
                <span data-void-type="caption">Apps that notify appear here once they are installed.</span>
              </void-row-text>
            </void-row>
          }
        >
          <For each={apps()}>
            {(s) => {
              const label = () => s.label || s.name;
              const appSound = () => hasAppSound(s);
              const mode = () => shownMode(appSoundMode(s.name), appSound());
              return (
                <void-row data-app={s.name}>
                  <void-row-text>
                    <span>{label()}</span>
                    <span data-void-type="caption">
                      {appSound() ? 'Has its own notification sound' : 'Uses the system sound'}
                    </span>
                  </void-row-text>
                  <void-actions>
                    <void-segmented-control
                      size="sm"
                      aria-label={`${label()} notification sound`}
                      prop:value={mode()}
                      ref={voidOn('void-segmented-control', 'void-change', (e) =>
                        setAppSoundMode(s.name, e.detail.value as AppSoundMode))}
                    >
                      <void-segmented-control-item value="app" prop:disabled={!appSound()}>
                        App sound
                      </void-segmented-control-item>
                      <void-segmented-control-item value="system">System default</void-segmented-control-item>
                      <void-segmented-control-item value="muted">Muted</void-segmented-control-item>
                    </void-segmented-control>
                    <void-button
                      size="sm"
                      variant="outline"
                      aria-label={`Preview ${label()} sound`}
                      prop:disabled={!appSound() || mode() !== 'app'}
                      ref={voidOn('void-button', 'void-click', () => void preview(s))}
                    >
                      Preview
                    </void-button>
                  </void-actions>
                </void-row>
              );
            }}
          </For>
        </Show>
      </void-rows>
    </SettingsGroup>
  );
};

export default NotificationSoundSettings;
