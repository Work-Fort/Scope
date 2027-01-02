// SPDX-License-Identifier: Apache-2.0
/**
 * "This computer" in Settings > Forts: whether a Fort manages it. To enroll it there is a window of the app
 * (`src/enroll`), as this page also runs the Forts' services. Nothing here ends an enrollment: only the Fort does.
 */
import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { Button } from '../access/parts';
import { dayAndTime } from '../lib/day-time';
import { hourCycle } from '../lib/hour-cycle';
import {
  THIS_COMPUTER_EVENT, THIS_COMPUTER_STATUS, getThisComputer, getThisComputerDetails, hostHas, listenHost, openEnrollThisComputer,
  type ThisComputer, type ThisComputerDetails,
} from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import { addToast } from '../stores/toasts';
import SettingsGroup from './settings-group';

const UNKNOWN = 'Unknown';
const when = (at: string) => (at ? dayAndTime(new Date(at), new Date(), hourCycle()) : UNKNOWN);

const Fact: Component<{ label: string; value: string }> = (props) => (
  <void-row class="this-computer__fact">
    <span class="this-computer__label">{props.label}</span>
    <span class="this-computer__value" data-fact={props.label}>{props.value}</span>
  </void-row>
);

const ThisComputerSettings: Component = () => {
  const [status, setStatus] = createSignal<ThisComputer | null>(null);
  const [details, setDetails] = createSignal<ThisComputerDetails | null>(null);
  const [open, setOpen] = createSignal(false);

  onSettled(() => {
    if (!hostHas(THIS_COMPUTER_STATUS)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const read = () => void getThisComputer().then((s) => { if (!disposed) setStatus(s); }, (e: unknown) => console.warn('this computer:', e));
    read();
    void listenHost(THIS_COMPUTER_EVENT, read).then((fn) => (disposed ? fn() : (unlisten = fn)));
    return () => {
      disposed = true;
      unlisten?.();
    };
  });

  const failed = (e: unknown) => {
    console.warn('this computer:', e);
    addToast('error', 'That did not work. Try again.');
  };
  const show = () => void getThisComputerDetails().then((d) => { setDetails(d); setOpen(true); }, failed);
  const fort = () => status()?.fort_name ?? '';
  const title = (s: ThisComputer) => ({ unsupported: 'Linux only for now', not_managed: 'Not managed', managed: `Managed by ${fort()}`, checking: 'Checking…' })[s.state];
  const about = (s: ThisComputer) =>
    s.state === 'managed' ? `Only ${fort()} can release it.`
      : s.state !== 'not_managed' ? ''
        : s.can_enroll ? 'No Fort controls this computer.' : 'None of your Forts has Devices.';

  return (
    <Show when={status()}>
      {(s) => (
        <>
          <SettingsGroup label="This computer" heading name="this-computer">
            <void-rows>
              <void-row class="fort-settings__row" data-this-computer={s().state}>
                <svg class="this-computer__icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                  <rect x="5" y="5" width="14" height="10" rx="1" /><path d="M3 19h18" stroke-linecap="round" />
                </svg>
                <void-row-text>
                  <span class="fort-settings__name">{title(s())}</span>
                  <Show when={about(s())}>{(text) => <span data-void-type="caption">{text()}</span>}</Show>
                </void-row-text>
                <Show when={s().state === 'not_managed' && s().can_enroll}>
                  <void-actions><Button onPress={() => void openEnrollThisComputer().catch(failed)}>Enroll…</Button></void-actions>
                </Show>
                <Show when={s().state === 'managed'}>
                  <void-actions><Button onPress={show}>Details…</Button></void-actions>
                </Show>
              </void-row>
            </void-rows>
          </SettingsGroup>
          <Portal>
            <void-dialog size="sm" data-dialog="this-computer" prop:open={open()} ref={voidOn('void-dialog', 'void-close', () => setOpen(false))}>
              <void-dialog-title>Managed by {details()?.fort_name ?? ''}</void-dialog-title>
              <void-dialog-body>
                <void-rows>
                  <Fact label="Name in Devices" value={details()?.name || UNKNOWN} />
                  <Fact label="Type" value={details()?.type || (details()?.no_type ? 'No type' : UNKNOWN)} />
                  <Fact label="Enrolled" value={when(details()?.enrolled_at ?? '')} />
                  <Fact label="Last contact" value={when(details()?.last_contact_at ?? '')} />
                </void-rows>
                <p class="this-computer__only">Only {details()?.fort_name ?? ''} can release it.</p>
              </void-dialog-body>
              <void-dialog-actions>
                <Button onPress={() => setOpen(false)}>Close</Button>
              </void-dialog-actions>
            </void-dialog>
          </Portal>
        </>
      )}
    </Show>
  );
};

export default ThisComputerSettings;
