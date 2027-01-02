// SPDX-License-Identifier: Apache-2.0
/**
 * Whom agents' commands run as. The app says which of the three accounts it allows now, and checks that
 * again before every command; nothing here decides it.
 */
import { For, Show, createSignal, onCleanup, onSettled, type Component } from 'solid-js';
import { Button } from '../access/parts';
import SettingsGroup from '../components/settings-group';
import { ACCOUNT_NAME, ACCOUNT_TITLE, APPROVER_NOTE, NO_ANSWER, Note } from '../components/shell-note';
import { granteeInfo, learnNames, type Grantee } from '../lib/device-grants';
import type { ShellAccount, ShellState } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import { checkAccounts, closeShellWindow, saveAccount, type AccountState } from './api';
import { Header } from './parts';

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
/** Why the separate account isn't ready, after the user has run the command. */
const NOT_READY: Record<Exclude<ShellState['separate'], 'ready'>, string> = {
  not_set_up: 'Not found yet. Run the command, then check again.',
  not_answering: NO_ANSWER,
  unsafe: 'The separate account has other rights than it should.',
};

const AccountWindow: Component<{ state: AccountState }> = (props) => {
  const [now, setNow] = createSignal(props.state);
  const state = () => now().shells;
  const [picked, setPicked] = createSignal<ShellAccount | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [steps, setSteps] = createSignal(false);
  const [notReady, setNotReady] = createSignal('');
  /** Counts up when names arrive. */
  const [named, setNamed] = createSignal(0);

  const allows = (a: ShellAccount | '') => a !== '' && state().allowed.includes(a);
  /** An account that the user chose is never replaced by another one without them. */
  const chosen = (): ShellAccount | '' => {
    const a = picked() ?? (state().account || state().default);
    return allows(a) ? a : '';
  };
  const canSave = () => !busy() && chosen() !== '' && (chosen() !== state().account || now().turn_on);

  /** One at a time, as every one of them asks the app. */
  async function run(work: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setFailed(false);
    try {
      await work();
    } catch (e) {
      console.error('shells window:', e);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  async function check(): Promise<ShellState> {
    const s = await checkAccounts();
    setNow(s);
    return s.shells;
  }
  onSettled(() => {
    void run(async () => void (await check()));
    if (props.state.shared.length) void learnNames().then(() => setNamed((n) => n + 1));
  });
  const save = () => {
    const account = chosen();
    if (canSave() && account !== '') void run(() => saveAccount(account)); // it closes the window
  };
  const showSteps = () => {
    setNotReady('');
    setCopied('');
    setSteps(true);
  };
  const checkSteps = () => void run(async () => {
    setNotReady('');
    const s = await check();
    if (s.separate !== 'ready') return void setNotReady(NOT_READY[s.separate]);
    setSteps(false);
    setPicked('separate');
  });

  const [copied, setCopied] = createSignal<'' | 'yes' | 'no'>('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  async function copy() {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(state().install_command);
      setCopied('yes');
      timer = setTimeout(() => setCopied(''), COPIED_MS);
    } catch {
      setCopied('no');
    }
  }

  /** What is so on this computer, below what an account means. */
  const here = (a: ShellAccount): string => {
    const s = state();
    if (a === 'separate') {
      return s.separate === 'ready' ? '' : s.separate === 'not_set_up' ? 'Not set up on this computer' : NOT_READY[s.separate];
    }
    if (a === 'own' || allows(a)) return '';
    return s.approver === 'yes' ? 'Blocked here: you can approve sudo on this computer' : 'Blocked here: WorkFort cannot check if you can approve sudo';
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
                  <Show when={a.value === 'separate' && state().separate === 'ready'} fallback={here(a.value)}>
                    <span class="sharing__state shell-choice__ready"><void-status-dot status="online" />Ready, account {ACCOUNT_NAME}</span>
                  </Show>
                </span>
              </div>
              <Show when={a.value === 'separate' && state().separate !== 'ready' && state().install_command}>
                <Button onPress={showSteps}>Show steps…</Button>
              </Show>
            </div>
          )}
        </For>
      </void-radio-group>
      <Show when={chosen() === 'own' && state().approver === 'yes'}><Note color="caution" name="approver">{APPROVER_NOTE}</Note></Show>
      <span data-void-type="caption">A change stops all commands that are running.</span>
    </>
  );

  const names = (all: Grantee[]) => (named(), all.length ? all.map((g) => granteeInfo(g).name).join(', ') : 'Only you');
  /** Whom "Save" gives a shell, or another account in it. */
  const Shared: Component = () => (
    <div data-shared>
      <SettingsGroup label="Who can use it" heading>
        <void-rows>
          <For each={now().shared}>
            {(s) => (
              <void-row data-shared-shell={s.local_id}>
                <void-row-text>
                  <span>{s.label}</span>
                  <span data-void-type="caption" class="shells-window__names">{names(s.recipients)}</span>
                </void-row-text>
              </void-row>
            )}
          </For>
        </void-rows>
      </SettingsGroup>
    </div>
  );

  return (
    <main class="shells-window">
      <Header title={ACCOUNT_TITLE} fort={now().fort_name} />
      <div class="shells-window__body shell-page">
        <Choices />
        <Show when={now().shared.length}><Shared /></Show>
        <p class="shells-window__failed" role="alert">{failed() && !steps() ? 'That did not work. Try again.' : ''}</p>
      </div>
      <footer class="shells-window__footer">
        <Button onPress={() => void closeShellWindow()}>Cancel</Button>
        <Button variant="filled" disabled={!canSave()} onPress={save}>Save</Button>
      </footer>
      <Show when={steps()}>
        <void-dialog
          prop:open={true} data-dialog="shell-steps"
          ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) setSteps(false); })}
        >
          <void-dialog-title>Set up the separate account</void-dialog-title>
          <void-dialog-body>
            <div class="shell-page">
              <span>1. {state().windows ? 'Run this command in PowerShell as administrator.' : 'Run this command in a terminal. It asks for your password.'}</span>
              <div class="shell-command">
                <code data-shell-command>{state().install_command}</code>
                <Button onPress={() => void copy()}>{copied() === 'yes' ? 'Copied' : 'Copy'}</Button>
              </div>
              <Show when={copied() === 'no'}><Note color="error" name="not-copied">Could not copy. Select the text and copy it yourself.</Note></Show>
              <span>2. Come back here and check.</span>
              <Show when={notReady()}><Note color="error" name="not-ready">{notReady()}</Note></Show>
              <p class="shells-window__failed" role="alert">{failed() ? 'That did not work. Try again.' : ''}</p>
            </div>
          </void-dialog-body>
          <void-dialog-actions>
            <Button onPress={() => setSteps(false)}>Close</Button>
            <Button variant="filled" disabled={busy()} onPress={checkSteps}>Check now</Button>
          </void-dialog-actions>
        </void-dialog>
      </Show>
    </main>
  );
};

export default AccountWindow;
