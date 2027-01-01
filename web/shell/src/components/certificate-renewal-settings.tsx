// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onSettled, type Component } from 'solid-js';
import { Button, MenuAction, MoreActions } from '../access/parts';
import { expiry, type Expiry } from '../lib/certificate-expiry';
import {
  CERTIFICATE_RENEWAL_EVENT,
  CERTIFICATE_RENEWAL_IMPORT,
  discoverCertificateRenewals,
  getCertificateRenewals,
  hostHas,
  importRenewalPins,
  isDesktopApp,
  listenHost,
  openCertificateRenewal,
  type CertificateRenewal,
} from '../lib/mobile';
import { addToast } from '../stores/toasts';
import SettingsGroup from './settings-group';

const TICK_MS = 60_000;

const TONE: Record<Expiry['tone'], string | undefined> = {
  normal: undefined,
  soon: 'certificate-renewal__soon',
  failed: 'certificate-renewal__failed',
};

/**
 * Settings > Forts (desktop only): when the CA certificates of each Fort end, and a button to renew them. The app
 * asks the Forts, verifies what they say and renews in native windows of its own: this page only opens them.
 */
const CertificateRenewalSettings: Component = () => {
  const [rows, setRows] = createSignal<CertificateRenewal[] | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());

  onSettled(() => {
    if (!isDesktopApp() || !hostHas(CERTIFICATE_RENEWAL_IMPORT)) return;
    let gone = false;
    let stop = () => {};
    const read = async () => {
      try {
        const list = await getCertificateRenewals();
        if (!gone) setRows(list);
      } catch {
        // What is shown stays.
      }
    };
    void read(); // at once, also without a connection
    // Read again, because the list may have changed while the Forts were asked.
    discoverCertificateRenewals().then(read, () => {});
    void listenHost(CERTIFICATE_RENEWAL_EVENT, () => void read()).then((unlisten) => {
      if (gone) unlisten();
      else stop = unlisten;
    });
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => {
      gone = true;
      stop();
      clearInterval(tick);
    };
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
      setRows(list);
      addToast('success', `Imported renewal pins: ${list.filter((r) => r.imported).map((r) => r.issuer).join(', ')}`);
    });

  return (
    <Show when={rows()}>
      {(list) => (
        <SettingsGroup
          label="Certificate renewal"
          heading
          name="certificate-renewal"
          empty={list().length === 0}
          actions={
            <MoreActions name="Certificate renewal">
              <MenuAction value="import-renewal-pins" disabled={busy()} onSelect={() => void importPins()}>Import renewal pins</MenuAction>
            </MoreActions>
          }
        >
          <void-rows>
            <For each={list()} keyed={(r: CertificateRenewal) => r.fort}>
              {(r) => (
                <void-row data-renewal-fort={r().fort}>
                  <void-row-text>
                    <span>{r().name}</span>
                    <Show when={expiry(r(), now())}>
                      {(line) => (
                        <span data-void-type="caption" class={TONE[line().tone]} data-renewal-expiry={line().tone}>{line().text}</span>
                      )}
                    </Show>
                  </void-row-text>
                  <void-actions>
                    <Button
                      label={`Renew CA certificates of ${r().name}`}
                      disabled={busy() || r().following}
                      onPress={() => void run(() => openCertificateRenewal(r().fort))}
                    >
                      Renew CA certificates
                    </Button>
                  </void-actions>
                </void-row>
              )}
            </For>
          </void-rows>
        </SettingsGroup>
      )}
    </Show>
  );
};

export default CertificateRenewalSettings;
