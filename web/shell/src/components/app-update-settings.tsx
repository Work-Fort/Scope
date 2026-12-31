import { Show, createSignal, onCleanup, type Component } from 'solid-js';
import { isDesktopApp, openExternalUrl, type AppUpdateState } from '../lib/mobile';
import { appUpdate, checkNow } from '../stores/app-update';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';

const FEEDBACK_MS = 2000;

/** `Dec 19, 2026, 14:30` in the user's clock format and time zone. */
export function formatCheckedAt(ms: number): string {
  const hourCycle = typeof window !== 'undefined' ? window.__WORKFORT_HOUR_CYCLE__ : undefined;
  return formatHostDate(new Date(ms), {
    dateStyle: 'medium',
    timeStyle: 'short',
    ...(hourCycle ? { hourCycle } : {}),
  });
}

/** The muted line next to "Check for updates". */
export function checkStatusText(state: AppUpdateState): string {
  if (state.checking) return 'Checking for updates…';
  if (state.last_error) return 'Unable to check right now';
  const checked = state.last_checked_at ? ` · last checked ${formatCheckedAt(state.last_checked_at)}` : '';
  if (state.update_available && state.latest) return `${state.latest.version} is available${checked}`;
  if (state.last_checked_at) return `WorkFort is up to date${checked}`;
  return 'Not checked yet';
}

/**
 * Settings > About > Updates (desktop only): current vs latest version, the
 * release notes, how to update (the installer for a downloaded app, else the
 * terminal command the app found for this Linux distribution, else nothing),
 * and "Check for updates".
 */
const AppUpdateSettings: Component = () => {
  const [copied, setCopied] = createSignal<'' | 'copied' | 'failed'>('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  async function copyCommand(command: string) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(command);
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
    clearTimeout(timer);
    timer = setTimeout(() => setCopied(''), FEEDBACK_MS);
  }

  return (
    <Show when={isDesktopApp() && appUpdate()}>
      {(state) => {
        const available = () => (state().update_available ? state().latest : null);
        return (
          <section class="settings-stack" data-app-update>
            <SettingsGroup label="Updates" heading>
              <void-rows>
                <void-row data-app-update-row="version">
                  <void-row-text>
                    <span>Latest version</span>
                    <Show when={available()}>
                      <span data-void-type="caption" class="about-settings__caption" data-app-update="compare">
                        You have {state().current_version}
                      </span>
                    </Show>
                  </void-row-text>
                  <span class="about-settings__update-version">
                    <span data-void-type="code" data-app-update="latest">
                      {state().latest?.version ?? 'Not available'}
                    </span>
                    <Show when={state().latest}>
                      <void-state
                        color={available() ? 'warning' : 'success'}
                        data-app-update="badge"
                      >
                        {available() ? 'Update available' : 'Up to date'}
                      </void-state>
                    </Show>
                  </span>
                </void-row>
                <Show when={available()}>
                  {(latest) => (
                    <>
                      <Show
                        when={latest().asset_name}
                        fallback={
                          <Show when={state().update_command}>
                            {(update) => (
                              <void-row data-app-update-row="command">
                                <void-row-text>
                                  <span>Update</span>
                                  <span data-void-type="caption" class="about-settings__caption">
                                    {update().caption}
                                  </span>
                                </void-row-text>
                                <span class="about-settings__update-command">
                                  <span data-void-type="code" data-app-update="command">{update().command}</span>
                                  <void-button
                                    size="sm"
                                    variant="outline"
                                    data-app-update="copy"
                                    aria-label="Copy update command"
                                    ref={voidOn('void-button', 'void-click', () => void copyCommand(update().command))}
                                  >
                                    {copied() === 'copied' ? 'Copied' : copied() === 'failed' ? 'Could not copy' : 'Copy'}
                                  </void-button>
                                </span>
                              </void-row>
                            )}
                          </Show>
                        }
                      >
                        <void-row data-app-update-row="download">
                          <void-row-text>
                            <span>Install</span>
                            <span data-void-type="caption" class="about-settings__caption">
                              Download {latest().asset_name} and run it.
                            </span>
                          </void-row-text>
                          <void-button
                            size="sm"
                            variant="filled"
                            data-app-update="download"
                            ref={voidOn('void-button', 'void-click', () => openExternalUrl(latest().download_url))}
                          >
                            Download {latest().version}
                          </void-button>
                        </void-row>
                      </Show>
                      <void-row data-app-update-row="notes">
                        <void-row-text><span>Release notes</span></void-row-text>
                        <void-button size="sm" variant="outline">
                          <a
                            href={latest().release_url}
                            data-app-update="notes"
                            onClick={(e) => {
                              e.preventDefault();
                              openExternalUrl(latest().release_url);
                            }}
                          >
                            What's new in {latest().version}
                          </a>
                        </void-button>
                      </void-row>
                    </>
                  )}
                </Show>
              </void-rows>
            </SettingsGroup>
            <div class="settings-actions">
              <void-button
                size="sm"
                variant="outline"
                data-app-update="check"
                prop:disabled={state().checking}
                ref={voidOn('void-button', 'void-click', () => void checkNow())}
              >
                Check for updates
              </void-button>
              <span role="status" class="about-settings__feedback" data-app-update="status">
                {checkStatusText(state())}
              </span>
            </div>
          </section>
        );
      }}
    </Show>
  );
};

export default AppUpdateSettings;
