// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Sharing > Shells: whom agents' commands run as. The user chooses one of three
 * accounts in a window of its own (a page in a narrow window). The app says which of them it
 * allows now, and checks that again before every command; nothing here decides it.
 */
import { For, Show, createEffect, createSignal, onCleanup, type Component } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { Button } from '../access/parts';
import { checkShellAccount, setShellAccount, type DeviceBridgeStatus, type ShellAccount, type ShellState } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import { addToast } from '../stores/toasts';
import SettingsGroup from './settings-group';
import { Chevron } from './sharing-icon';

export const ACCOUNT_TITLE = 'Account for agents';
const ACCOUNT_NAME = 'workfort-shell';
const COPIED_MS = 2000;

const ACCOUNTS: Array<{ value: ShellAccount; title: string; about: string }> = [
  {
    value: 'separate', title: 'A separate account (safest)',
    about: 'Agents get their own account without admin rights. They cannot approve sudo and only open files that this account may read.',
  },
  {
    value: 'own_unless_approver', title: 'Your account, if it cannot approve sudo',
    about: 'Agents have all your rights. Blocked on computers where you can approve sudo.',
  },
  { value: 'own', title: 'Your account, always', about: 'Agents have all your rights, even where you can approve sudo.' },
];
const APPROVER_NOTE = 'You can approve sudo on this computer. Agents could approve their own sudo requests.';
const NO_ANSWER = 'The separate account does not answer.';
/** Why the separate account isn't ready, after the user has run the command. */
const NOT_READY: Record<Exclude<ShellState['separate'], 'ready'>, string> = {
  not_set_up: 'Not found yet. Run the command, then check again.',
  not_answering: NO_ANSWER,
  unsafe: 'The separate account has other rights than it should.',
};

const Note: Component<{ color: 'caution' | 'error'; name: string; actions?: JSX.Element; children: JSX.Element }> = (props) => (
  <void-banner color={props.color} data-shell-note={props.name}>
    <void-banner-description>
      <span class={['shell-note', `shell-note--${props.color}`]}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3.5 2.5 20h19zM12 10v4.5M12 17.25h.01" />
        </svg>
        <span>{props.children}</span>
      </span>
    </void-banner-description>
    <Show when={props.actions}><void-banner-actions>{props.actions}</void-banner-actions></Show>
  </void-banner>
);

export function createShells(of: {
  state: () => ShellState | undefined;
  narrow: () => boolean;
  setStatus: (s: DeviceBridgeStatus) => void;
  /** Turns the kind on, or off. */
  turn: (on: boolean) => Promise<void>;
}) {
  /** The accounts are on the screen. `turnOn`: because the user turned shells on and has to choose first. */
  const [choosing, setChoosing] = createSignal<{ turnOn: boolean } | null>(null);
  const [picked, setPicked] = createSignal<ShellAccount | null>(null);
  const [busy, setBusy] = createSignal(false);
  /** The switch is on while the app checks the account, and shells aren't yet. */
  const [turning, setTurning] = createSignal(false);
  const [steps, setSteps] = createSignal(false);
  const [notReady, setNotReady] = createSignal('');

  const allows = (a: ShellAccount | '') => a !== '' && !!of.state()?.allowed.includes(a);
  /** An account that the user chose is never replaced by another one without them. */
  const chosen = (): ShellAccount | '' => {
    const s = of.state();
    const a = picked() ?? (s?.account || s?.default || '');
    return allows(a) ? a : '';
  };
  const canSave = () => !busy() && chosen() !== '' && (chosen() !== of.state()?.account || !!choosing()?.turnOn);

  const failed = (e: unknown) => {
    console.error('shells:', e);
    addToast('error', 'Could not change the device bridge');
  };
  async function check(): Promise<ShellState | undefined> {
    const s = await checkShellAccount();
    of.setStatus(s);
    return s.shells;
  }
  /** One at a time, as every one of them asks the app. */
  async function run(work: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    try {
      await work();
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  }

  function open(turnOn: boolean) {
    setPicked(null);
    setChoosing({ turnOn });
  }
  function close() {
    setSteps(false);
    setChoosing(null);
  }
  const change = () => {
    open(false);
    void run(async () => void (await check()));
  };
  const checkAgain = () => void run(async () => void (await check()));
  async function toggle(on: boolean) {
    if (!on) return of.turn(false);
    setTurning(true);
    await run(async () => {
      const s = await check();
      const account = s?.account || s?.default;
      if (account && s!.allowed.includes(account)) await of.turn(true);
      else open(true);
    });
    setTurning(false);
  }
  const save = () => {
    const account = chosen();
    if (!canSave() || account === '') return;
    void run(async () => {
      of.setStatus(await setShellAccount(account));
      if (choosing()?.turnOn) await of.turn(true);
      close();
    });
  };
  const showSteps = () => {
    setNotReady('');
    setSteps(true);
  };
  const checkSteps = () => void run(async () => {
    setNotReady('');
    const s = await check();
    if (!s) return;
    if (s.separate !== 'ready') return void setNotReady(NOT_READY[s.separate]);
    setSteps(false);
    setPicked('separate');
  });

  // --- On the page of the shells ---

  const separate = () => of.state()?.account === 'separate';
  const Notes: Component = () => (
    <>
      <Show when={separate() && of.state()!.separate !== 'ready'}>
        <Note color="error" name="no-answer" actions={<Button disabled={busy()} onPress={checkAgain}>Check again</Button>}>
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
                <span data-void-type="caption">{separate() ? 'Separate account' : used()}</span>
              </void-row-text>
              <Chevron />
            </void-row>
          </void-rows>
        </SettingsGroup>
      </Show>
      <Notes />
    </>
  );

  // --- The choice ---

  /** What is so on this computer, below what an account means. */
  const here = (a: ShellAccount): string => {
    const s = of.state()!;
    if (a === 'separate') {
      return s.separate === 'ready' ? '' : s.separate === 'not_set_up' ? 'Not set up on this computer' : NOT_READY[s.separate];
    }
    if (a === 'own' || allows(a)) return '';
    return s.approver === 'yes' ? 'Blocked here: you can approve sudo on this computer' : 'Blocked here: Scope cannot check if you can approve sudo';
  };
  const Choices: Component = () => (
    <>
      <void-radio-group
        aria-label={ACCOUNT_TITLE} prop:value={chosen()} prop:disabled={busy()}
        ref={voidOn('void-radio-group', 'void-change', (e) => { if (e.target === e.currentTarget) setPicked(e.detail.value as ShellAccount); })}
      >
        <For each={ACCOUNTS}>
          {(a) => (
            <div
              class={['shell-choice', { 'shell-choice--on': chosen() === a.value, 'shell-choice--off': !allows(a.value) }]}
              data-shell-choice={a.value}
              onClick={() => { if (!busy() && allows(a.value)) setPicked(a.value); }}
            >
              <div class="shell-choice__text">
                <void-radio value={a.value} prop:disabled={!allows(a.value)} aria-describedby={`shell-about-${a.value} shell-here-${a.value}`}>{a.title}</void-radio>
                <span id={`shell-about-${a.value}`} data-void-type="caption" class="shell-choice__about">{a.about}</span>
                <span id={`shell-here-${a.value}`} class="shell-choice__here" data-shell-here>
                  <Show when={a.value === 'separate' && of.state()?.separate === 'ready'} fallback={of.state() && here(a.value)}>
                    <span class="sharing__state shell-choice__ready"><void-status-dot status="online" />Ready, account {ACCOUNT_NAME}</span>
                  </Show>
                </span>
              </div>
              <Show when={a.value === 'separate' && of.state()?.separate !== 'ready' && of.state()?.install_command}>
                <Button onPress={showSteps}>Show steps…</Button>
              </Show>
            </div>
          )}
        </For>
      </void-radio-group>
      <Show when={chosen() === 'own' && of.state()?.approver === 'yes'}><Note color="caution" name="approver">{APPROVER_NOTE}</Note></Show>
      <span data-void-type="caption">A change stops all commands that are running.</span>
    </>
  );
  const Save: Component = () => <Button variant="filled" disabled={!canSave()} onPress={save}>Save</Button>;
  const Page: Component = () => (
    <div class="shell-page" data-shell-page>
      <Choices />
      <div class="shell-page__save"><Save /></div>
    </div>
  );

  // --- The steps ---

  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  createEffect(steps, (shown) => { if (!shown) setCopied(false); });
  async function copy() {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(of.state()!.install_command);
      setCopied(true);
      timer = setTimeout(() => setCopied(false), COPIED_MS);
    } catch {
      addToast('error', 'Could not copy. Select the text and copy it yourself.');
    }
  }

  /** In portals, so that their events don't reach the Settings dialog. */
  const Windows: Component = () => (
    <>
      <Show when={choosing() && !of.narrow()}>
        <Portal>
          <void-dialog
            prop:open={true} data-dialog="shell-account"
            ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) close(); })}
          >
            <void-dialog-title>{ACCOUNT_TITLE}</void-dialog-title>
            <void-dialog-body><div class="shell-page"><Choices /></div></void-dialog-body>
            <void-dialog-actions>
              <Button onPress={close}>Cancel</Button>
              <Save />
            </void-dialog-actions>
          </void-dialog>
        </Portal>
      </Show>
      <Show when={choosing() && steps()}>
        <Portal>
          <void-dialog
            prop:open={true} data-dialog="shell-steps"
            ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) setSteps(false); })}
          >
            <void-dialog-title>Set up the separate account</void-dialog-title>
            <void-dialog-body>
              <div class="shell-page">
                <span>1. {of.state()?.windows ? 'Run this command in PowerShell as administrator.' : 'Run this command in a terminal. It asks for your password.'}</span>
                <div class="shell-command">
                  <code data-shell-command>{of.state()?.install_command}</code>
                  <Button onPress={() => void copy()}>{copied() ? 'Copied' : 'Copy'}</Button>
                </div>
                <span>2. Come back here and check.</span>
                <Show when={notReady()}><Note color="error" name="not-ready">{notReady()}</Note></Show>
              </div>
            </void-dialog-body>
            <void-dialog-actions>
              <Button onPress={() => setSteps(false)}>Close</Button>
              <Button variant="filled" disabled={busy()} onPress={checkSteps}>Check now</Button>
            </void-dialog-actions>
          </void-dialog>
        </Portal>
      </Show>
    </>
  );

  return { turning, toggle, choosing: () => !!choosing(), close, Account, Page, Windows };
}
