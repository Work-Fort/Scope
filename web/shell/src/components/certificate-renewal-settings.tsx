// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onSettled, type Component } from 'solid-js';
import { Button } from '../access/parts';
import {
  CERTIFICATE_RENEWAL_IMPORT,
  getRenewalPins,
  hostHas,
  importRenewalPins,
  isDesktopApp,
  openCertificateRenewal,
  type RenewalPins,
} from '../lib/mobile';
import { addToast } from '../stores/toasts';
import SettingsGroup from './settings-group';

/**
 * Settings > Forts (desktop only): whose CA certificates this device can renew, and with which
 * hardware keys. The file is chosen, checked, confirmed and kept by the app, and the renewal has native
 * windows of its own: this page only opens them.
 */
const CertificateRenewalSettings: Component = () => {
  const [pins, setPins] = createSignal<RenewalPins[] | null>(null);
  const [busy, setBusy] = createSignal(false);

  onSettled(() => {
    if (!isDesktopApp() || !hostHas(CERTIFICATE_RENEWAL_IMPORT)) return;
    getRenewalPins()
      .then((list) => setPins(list))
      .catch(() => setPins(null));
  });

  /** The app's refusals are for people to read. */
  async function run(work: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    try {
      await work();
    } catch (e) {
      addToast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const importPins = () =>
    run(async () => {
      const list = await importRenewalPins();
      if (!list) return; // no file was chosen, or not confirmed
      setPins(list);
      addToast('success', `Imported renewal pins: ${list.map((p) => p.issuer).join(', ')}`);
    });

  return (
    <Show when={pins()}>
      {(list) => (
        <SettingsGroup label="Certificate renewal" heading name="certificate-renewal">
          <void-rows>
            <For each={list()} keyed={(p: RenewalPins) => p.fort}>
              {(p) => (
                <void-row data-renewal-issuer={p().issuer}>
                  <void-row-text>
                    <span>{p().issuer}</span>
                    <span data-void-type="caption">{p().fort}</span>
                    <span data-void-type="caption" data-renewal-keys>{p().keys.join(', ')}</span>
                    <Show when={!p().shown && !p().open}>
                      <span data-void-type="caption" data-renewal-closed>Open this Fort to renew its CA certificates.</span>
                    </Show>
                  </void-row-text>
                  <Show when={p().shown}>
                    <void-actions>
                      <Button disabled={busy()} onPress={() => void run(openCertificateRenewal)}>Renew CA certificates</Button>
                    </void-actions>
                  </Show>
                </void-row>
              )}
            </For>
            <void-row data-renewal-import>
              <void-actions>
                <Button disabled={busy()} onPress={() => void importPins()}>Import renewal pins</Button>
              </void-actions>
            </void-row>
          </void-rows>
        </SettingsGroup>
      )}
    </Show>
  );
};

export default CertificateRenewalSettings;
