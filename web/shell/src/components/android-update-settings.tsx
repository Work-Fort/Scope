// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onCleanup, onSettled, type Component } from 'solid-js';
import {
  STORE_UPDATE_EVENT, checkStoreUpdate, openStoreUpdate, storeUpdatesSupported, type StoreUpdateState,
} from '../lib/android-host';
import { isAndroidApp } from '../lib/mobile';
import { voidOn } from '../lib/void-events';

/** The muted line below "Google Play"; empty where the badge says it all. */
export function storeStatusText(state: StoreUpdateState | null, checking: boolean): string {
  if (checking) return 'Checking Google Play for updates...';
  if (!state) return 'Not checked yet';
  if (state.downloaded || state.available) return '';
  return state.error ? 'Unable to check right now' : 'WorkFort is up to date';
}

const Updates: Component = () => {
  const [state, setState] = createSignal<StoreUpdateState | null>(null);
  const [checking, setChecking] = createSignal(false);
  let gone = false;
  // Counts what was heard, so that a slow answer doesn't undo a finished download.
  let heard = 0;

  const onUpdate = (e: Event) => {
    heard += 1;
    setState((e as CustomEvent<StoreUpdateState>).detail);
  };
  window.addEventListener(STORE_UPDATE_EVENT, onUpdate);
  onCleanup(() => {
    gone = true;
    window.removeEventListener(STORE_UPDATE_EVENT, onUpdate);
  });

  async function check() {
    const before = heard;
    setChecking(true);
    const next = await checkStoreUpdate().catch((e): StoreUpdateState => ({ supported: true, error: String(e) }));
    if (gone) return;
    if (heard === before) setState(next);
    setChecking(false);
  }
  onSettled(() => void check());

  const downloaded = () => Boolean(state()?.downloaded);
  const available = () => Boolean(state()?.available) && !downloaded();
  return (
    <section class="about-settings__group" aria-labelledby="about-store-updates" data-store-update>
      <h3 class="about-settings__heading" id="about-store-updates">Updates</h3>
      <void-rows>
        <void-row>
          <void-row-text>
            <span>Google Play</span>
            <span role="status" data-void-type="caption" class="about-settings__caption" data-store-update="status">
              {storeStatusText(state(), checking())}
            </span>
          </void-row-text>
          <Show when={downloaded() || available()}>
            <void-badge size="sm" color={downloaded() ? 'success' : 'warning'} variant="filled" data-store-update="badge">
              {downloaded() ? 'Update ready' : 'Update available'}
            </void-badge>
          </Show>
        </void-row>
      </void-rows>
      <div class="about-settings__actions">
        <Show when={downloaded() || available()}>
          <void-button
            size="sm"
            variant="filled"
            data-store-update="update"
            ref={voidOn('void-button', 'void-click', () => openStoreUpdate())}
          >
            {downloaded() ? 'Restart to update' : 'Update now'}
          </void-button>
        </Show>
        <Show when={!downloaded()}>
          <void-button
            size="sm"
            variant="outline"
            data-store-update="check"
            prop:disabled={checking()}
            ref={voidOn('void-button', 'void-click', () => void check())}
          >
            Check for updates
          </void-button>
        </Show>
        <Show when={!downloaded() && !available()}>
          <void-button
            size="sm"
            variant="outline"
            data-store-update="listing"
            ref={voidOn('void-button', 'void-click', () => openStoreUpdate(true))}
          >
            Open in Google Play
          </void-button>
        </Show>
      </div>
    </section>
  );
};

/**
 * Settings > About > Updates in the Android app from Google Play. Google Play has the update and
 * installs it. Everywhere else there is nothing to show.
 */
const AndroidUpdateSettings: Component = () => (
  <Show when={isAndroidApp() && storeUpdatesSupported()}>
    <Updates />
  </Show>
);

export default AndroidUpdateSettings;
