import { For, Show, createEffect, createSignal, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import {
  CLOCK_OPTIONS,
  clockPreference,
  setClockPreference,
  type ClockPreference,
} from '../lib/hour-cycle';
import {
  MAX_TEXT_SCALE,
  MIN_TEXT_SCALE,
  TEXT_SCALE_STEP,
  applyHandedness,
  applyTextScale,
  applyTheme,
  handedness,
  snapTextScale,
  textScale,
  theme,
  type Handedness,
  type Theme,
} from '../stores/theme';
import ThemeSettings from './theme-settings';
import AboutSettings from './about-settings';
import CriticalAlertSettings from './critical-alert-settings';
import DirectNotificationSettings from './direct-notification-settings';
import NotificationScheduleSettings from './notification-schedule-settings';
import NotificationSoundSettings from './notification-sound-settings';
import TraySettings from './tray-settings';
import DeviceBridgeSettings from './device-bridge-settings';
import SudoDeviceSettings from './sudo-device-settings';
import { CloudAccountSettings } from './cloud-account-deletion';
import LocalStackSettings from './local-stack-settings';
import { localStack } from '../stores/local-stack';
import FortSettings from './fort-settings';
import SettingsGroup from './settings-group';
import { AccessSettings } from '../access/pages';
import { voidOn } from '../lib/void-events';

const percent = (scale: number) => Math.round(scale * 100);

export type SettingsTab = 'general' | 'notifications' | 'theme' | 'forts' | 'access' | 'local' | 'about';

/** Shell preferences. Every change applies and persists immediately. */
const SettingsDialog: Component<{ open: boolean; onClose: () => void; initialTab?: SettingsTab }> = (props) => {
  const [tab, setTab] = createSignal<string>(props.initialTab ?? 'general');

  const [shown, setShown] = createSignal(false);
  let tabs: HTMLElementTagNameMap['void-tabs'] | undefined;

  // Opening shows the tab the caller asked for (Settings… or About…). The
  // dialog focuses the selected tab as it opens, so select first and open
  // after: in one update the focus would land on the tab used last.
  createEffect(
    () => [props.open, props.initialTab] as const,
    ([open, initial]) => {
      if (open) {
        const next = initial ?? 'general';
        if (tabs) tabs.value = next;
        setTab(next);
      }
      setShown(open);
    },
  );

  function handleTextSize(e: CustomEvent<{ value: number | null }>) {
    const { value } = e.detail;
    if (value !== null) applyTextScale(snapTextScale(value / 100));
    // A cleared or off-step entry can leave the scale as it was, so no signal
    // fires: write the live value back.
    (e.currentTarget as HTMLElement & { value: number | null }).value = percent(textScale());
  }

  return (
    <Portal>
      <void-dialog
        ref={voidOn('void-dialog', 'void-close', () => props.onClose())}
        class="settings"
        size="lg"
        prop:open={shown()}
      >
        <void-dialog-title>Settings</void-dialog-title>
        <void-dialog-body>
          <div class="settings-tabs">
            <void-tabs
              prop:value={tab()}
              ref={[
                (el) => (tabs = el),
                voidOn('void-tabs', 'void-change', (e) => {
                  // Controls inside the panels fire void-change too, and it bubbles.
                  if (e.target === e.currentTarget) setTab(e.detail.value);
                }),
              ]}
            >
              <void-tabs-list>
                <void-tabs-trigger value="general">General</void-tabs-trigger>
                <void-tabs-trigger value="forts" data-settings-tab="forts">Forts</void-tabs-trigger>
                <void-tabs-trigger value="notifications">Notifications</void-tabs-trigger>
                <void-tabs-trigger value="theme">Theme</void-tabs-trigger>
                <void-tabs-trigger value="access">Access</void-tabs-trigger>
                <Show when={localStack().updates?.initialized}>
                  <void-tabs-trigger value="local" data-settings-tab="local">Local WorkFort</void-tabs-trigger>
                </Show>
                <void-tabs-trigger value="about">About</void-tabs-trigger>
              </void-tabs-list>
              <void-tabs-content value="general">
                <div class="settings-panel">
                  <SettingsGroup label="General">
                    <void-rows>
                      <void-row>
                        <void-row-text><span>Color scheme</span></void-row-text>
                        <void-segmented-control
                          aria-label="Color scheme"
                          prop:value={theme()}
                          ref={voidOn('void-segmented-control', 'void-change', (e) => applyTheme(e.detail.value as Theme))}
                        >
                          <void-segmented-control-item value="light">Light</void-segmented-control-item>
                          <void-segmented-control-item value="dark">Dark</void-segmented-control-item>
                        </void-segmented-control>
                      </void-row>
                      <void-row>
                        <void-row-text><span>Clock format</span></void-row-text>
                        <void-segmented-control
                          aria-label="Clock format"
                          prop:value={clockPreference()}
                          ref={voidOn('void-segmented-control', 'void-change', (e) =>
                            setClockPreference(e.detail.value as ClockPreference))}
                        >
                          <For each={CLOCK_OPTIONS}>
                            {(o) => (
                              <void-segmented-control-item value={o.value}>{o.label}</void-segmented-control-item>
                            )}
                          </For>
                        </void-segmented-control>
                      </void-row>
                      <void-row>
                        <void-row-text><span>Text zoom</span></void-row-text>
                        <div class="settings-number">
                          <void-number-input
                            label="Text zoom"
                            unit="%"
                            prop:min={percent(MIN_TEXT_SCALE)}
                            prop:max={percent(MAX_TEXT_SCALE)}
                            prop:step={percent(TEXT_SCALE_STEP)}
                            prop:value={percent(textScale())}
                            ref={voidOn('void-number-input', 'void-change', handleTextSize)}
                          />
                        </div>
                      </void-row>
                      <void-row>
                        <void-row-text><span>Menu side</span></void-row-text>
                        <void-segmented-control
                          aria-label="Menu side"
                          prop:value={handedness()}
                          ref={voidOn('void-segmented-control', 'void-change', (e) =>
                            applyHandedness(e.detail.value as Handedness))}
                        >
                          <void-segmented-control-item value="left">Left</void-segmented-control-item>
                          <void-segmented-control-item value="right">Right</void-segmented-control-item>
                        </void-segmented-control>
                      </void-row>
                      <TraySettings />
                    </void-rows>
                  </SettingsGroup>
                  <DeviceBridgeSettings open={props.open} />
                  <SudoDeviceSettings open={props.open} />
                  <CloudAccountSettings />
                </div>
              </void-tabs-content>
              <void-tabs-content value="forts">
                <div class="settings-panel">
                  <Show when={tab() === 'forts' && props.open}>
                    <FortSettings />
                  </Show>
                </div>
              </void-tabs-content>
              <void-tabs-content value="notifications">
                <div class="settings-panel">
                  <Show when={tab() === 'notifications'}>
                    <NotificationScheduleSettings />
                    <CriticalAlertSettings />
                    <DirectNotificationSettings />
                    <NotificationSoundSettings />
                  </Show>
                </div>
              </void-tabs-content>
              <void-tabs-content value="theme">
                <div class="settings-panel">
                  {/* Built when first shown: a dozen live controls the General tab does not need. */}
                  <Show when={tab() === 'theme'}>
                    <ThemeSettings />
                  </Show>
                </div>
              </void-tabs-content>
              <void-tabs-content value="access">
                <div class="settings-panel">
                  <Show when={tab() === 'access'}>
                    <AccessSettings onLeave={props.onClose} />
                  </Show>
                </div>
              </void-tabs-content>
              <Show when={localStack().updates?.initialized}>
                <void-tabs-content value="local">
                  <div class="settings-panel">
                    <Show when={tab() === 'local'}>
                      <LocalStackSettings />
                    </Show>
                  </div>
                </void-tabs-content>
              </Show>
              <void-tabs-content value="about">
                <div class="settings-panel">
                  <Show when={tab() === 'about'}>
                    <AboutSettings />
                  </Show>
                </div>
              </void-tabs-content>
            </void-tabs>
          </div>
        </void-dialog-body>
      </void-dialog>
    </Portal>
  );
};

export default SettingsDialog;
