// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Sharing > Shells: whom agents' commands run as. This page also runs the fort's services, so
 * it only shows that and turns shells off. The app's own window (`src/shells`) chooses the account, turns
 * shells on and says who can use one.
 */
import { Show, createSignal, type Component } from 'solid-js';
import { Button } from '../access/parts';
import { checkShellAccount, openShellAccess, openShellAccount, type DeviceBridgeStatus, type ShellState } from '../lib/mobile';
import { addToast } from '../stores/toasts';
import { reason } from './device-access';
import SettingsGroup from './settings-group';
import { ACCOUNT_NAME, ACCOUNT_TITLE, APPROVER_NOTE, NO_ANSWER, Note } from './shell-note';
import { Chevron } from './sharing-icon';

/** Stands for the switch of all shells in `turning`. */
const ALL = '';

export function createShells(of: {
  state: () => ShellState | undefined;
  narrow: () => boolean;
  setStatus: (s: DeviceBridgeStatus) => void;
  turnOff: () => Promise<void>;
}) {
  const [busy, setBusy] = createSignal(false);
  /** The switch that the user turned on. It goes back at once: only the window turns shells on. */
  const [turning, setTurning] = createSignal<string | null>(null);

  async function show(open: () => Promise<void>) {
    try {
      await open();
    } catch (e) {
      console.error('shells:', e);
      addToast('error', reason(e));
    }
  }
  async function showFor(which: string, open: () => Promise<void>) {
    setTurning(which);
    await show(open);
    setTurning(null);
  }
  const change = () => void show(openShellAccount);
  const edit = (localId: string) => void show(() => openShellAccess(localId));
  const toggle = (on: boolean) => (on ? showFor(ALL, openShellAccount) : of.turnOff());
  const turnOn = (localId: string) => showFor(localId, () => openShellAccess(localId));

  async function checkAgain() {
    if (busy()) return;
    setBusy(true);
    try {
      of.setStatus(await checkShellAccount());
    } catch (e) {
      console.error('shells:', e);
      addToast('error', 'Could not change the device bridge');
    } finally {
      setBusy(false);
    }
  }

  const separate = () => of.state()?.account === 'separate';
  const Notes: Component = () => (
    <>
      <Show when={separate() && of.state()!.separate !== 'ready'}>
        <Note color="error" name="no-answer" actions={<Button disabled={busy()} onPress={() => void checkAgain()}>Check again</Button>}>
          {NO_ANSWER} Agents cannot use any shell until it works again.
        </Note>
      </Show>
      <Show when={of.state()?.account === 'own' && of.state()!.approver === 'yes'}>
        <Note color="caution" name="approver">{APPROVER_NOTE}</Note>
      </Show>
    </>
  );
  const used = () => (separate() ? 'Agents use a separate account' : 'Agents use your account');
  const Account: Component = () => (
    <>
      <Show
        when={of.narrow()}
        fallback={
          <div class="shell-account" data-shell-account>
            <div class="shell-account__text">
              <span>{used()}</span>
              <span data-void-type="caption">{separate() ? `${ACCOUNT_NAME}, cannot approve sudo` : 'All your rights'}</span>
            </div>
            <Button onPress={change}>Change…</Button>
          </div>
        }
      >
        <SettingsGroup label={ACCOUNT_TITLE}>
          <void-rows>
            <void-row data-shell-account>
              <void-row-text>
                <button type="button" onClick={change}>{ACCOUNT_TITLE}</button>
                <span data-void-type="caption">{separate() ? 'Separate account' : 'Your account'}</span>
              </void-row-text>
              <Chevron />
            </void-row>
          </void-rows>
        </SettingsGroup>
      </Show>
      <Notes />
    </>
  );

  return { turning: (localId = ALL) => turning() === localId, toggle, turnOn, edit, Account };
}
