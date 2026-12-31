import { For, Show, createEffect, createSignal, onCleanup, type Component } from 'solid-js';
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
  TOUCH_BY_DEFAULT_QUERY,
  applyHandedness,
  applyTextScale,
  applyTheme,
  applyTouchInterface,
  handedness,
  snapTextScale,
  textScale,
  theme,
  touchInterface,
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
import SharingSettings, { canShare, type SharingPage } from './sharing-settings';
import SudoDeviceSettings from './sudo-device-settings';
import { CloudAccountSettings } from './cloud-account-deletion';
import LocalStackSettings from './local-stack-settings';
import { localStack } from '../stores/local-stack';
import FortSettings from './fort-settings';
import SettingsGroup from './settings-group';
import { AccessSettings } from '../access/pages';
import { MenuAction, MoreActions } from '../access/parts';
import type { OpenDeviceAccess } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import { watchMediaQuery } from '../lib/mobile-back';

const percent = (scale: number) => Math.round(scale * 100);

export type SettingsTab = 'general' | 'sharing' | 'notifications' | 'theme' | 'forts' | 'access' | 'local' | 'about';

/** Shell preferences. Every change applies and persists immediately. `access`: opens Sharing with who can use this device. */
const SettingsDialog: Component<{ open: boolean; onClose: () => void; initialTab?: SettingsTab; access?: OpenDeviceAccess }> = (props) => {
  const [tab, setTab] = createSignal<string>(props.initialTab ?? 'general');

  const sharing = canShare();
  /** In a narrow window Sharing has pages of its own, in place of the tabs. */
  const [page, setPage] = createSignal<SharingPage | null>(null);
  const subpage = () => (tab() === 'sharing' ? page() : null);
  let back: HTMLElement | undefined;
  // The row that led here is gone, and the focus with it.
  createEffect(() => subpage()?.title, (title) => { if (title) queueMicrotask(() => back?.focus()); });

  const [shown, setShown] = createSignal(false);
  /** The dialog is on the screen: another one that opens from now on is in front of it. */
  const [settled, setSettled] = createSignal(false);
  let dialog: HTMLElementTagNameMap['void-dialog'] | undefined;
  const touchQuery = watchMediaQuery(TOUCH_BY_DEFAULT_QUERY, (matches) => setTouchByDefault(matches));
  const [touchByDefault, setTouchByDefault] = createSignal(touchQuery.matches);
  onCleanup(touchQuery.dispose);
  let tabs: HTMLElementTagNameMap['void-tabs'] | undefined;

  // Opening shows the tab the caller asked for (Settings… or About…). The
  // dialog focuses the selected tab as it opens, so select first and open
  // after: in one update the focus would land on the tab used last.
  createEffect(
    () => [props.open, props.initialTab, props.access] as const,
    ([open, initial]) => {
      if (open) {
        const next = initial === 'sharing' && !sharing ? 'general' : (initial ?? 'general');
        if (tabs) tabs.value = next;
        setTab(next);
      }
      setShown(open);
    },
  );
  createEffect(shown, (open) => {
    if (!open) return void setSettled(false);
    void Promise.resolve(dialog?.updateComplete).then(() => setSettled(shown()));
  });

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
        ref={[(el) => { dialog = el; }, voidOn('void-dialog', 'void-close', () => props.onClose())]}
        class="settings"
        size="lg"
        prop:open={shown()}
      >
        <void-dialog-title>
          <Show when={subpage()} fallback="Settings">
            {(p) => (
              <span class="settings__page">
                <void-button variant="ghost" aria-label="Back" data-action="back" ref={[(el) => { back = el; }, voidOn('void-button', 'void-click', () => p().back())]}>
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="m15 5-7 7 7 7" />
                  </svg>
                </void-button>
                <span class="settings__page-title">{p().title}</span>
                <Show when={p().remove || p().actions?.length}>
                  <MoreActions name={p().title}>
                    <For each={p().actions ?? []} keyed={(a) => a.value}>
                      {(a) => <MenuAction value={a().value} onSelect={() => a().run()}>{a().label}</MenuAction>}
                    </For>
                    <Show when={p().remove}><MenuAction value="remove" destructive onSelect={() => p().remove?.()}>Remove</MenuAction></Show>
                  </MoreActions>
                </Show>
              </span>
            )}
          </Show>
        </void-dialog-title>
        <void-dialog-body class="settings__body">
          <div class={['settings-tabs', { 'settings-tabs--page': !!subpage() }]}>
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
                <Show when={sharing}><void-tabs-trigger value="sharing" data-settings-tab="sharing">Sharing</void-tabs-trigger></Show>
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
                      <Show when={!touchByDefault()}>
                        <void-row>
                          <void-row-text>
                            <span>Touch interface</span>
                            <span data-void-type="caption">
                              Makes buttons, lists and menus bigger, so they are easy to hit with a finger.
                            </span>
                          </void-row-text>
                          <void-switch
                            aria-label="Touch interface"
                            prop:checked={touchInterface()}
                            ref={voidOn('void-switch', 'void-change', (e) => applyTouchInterface(e.detail.checked))}
                          />
                        </void-row>
                      </Show>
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
                  <SudoDeviceSettings open={props.open} />
                  <CloudAccountSettings />
                </div>
              </void-tabs-content>
              <Show when={sharing}>
                <void-tabs-content value="sharing">
                  <SharingSettings open={props.open} active={settled() && tab() === 'sharing'} request={props.access} onPage={setPage} />
                </void-tabs-content>
              </Show>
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
