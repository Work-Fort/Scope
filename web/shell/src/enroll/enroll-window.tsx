// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, type Component } from 'solid-js';
import { Button } from '../access/parts';
import { voidOn } from '../lib/void-events';
import { closeEnrollWindow, enroll, waitForEnrollment, type EnrollResult, type EnrollWindowState } from './api';

const NO_CODE = 'Enter the code.';
const BAD_CODE = "This code doesn't work. Check it, or ask for a new one.";

const EnrollWindow: Component<{ forts: EnrollWindowState['forts'] }> = (props) => {
  const [fort, setFort] = createSignal(props.forts[0]?.id ?? '');
  const [code, setCode] = createSignal('');
  /** The Fort that wants a code from an admin. */
  const [needsCode, setNeedsCode] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [result, setResult] = createSignal<EnrollResult | 'no_code' | ''>('');

  const name = () => props.forts.find((f) => f.id === fort())?.name ?? '';
  const asksCode = () => needsCode() === fort() && fort() !== '';
  const message = () => {
    switch (result()) {
      case 'no_password': return 'Not enrolled. The admin password is needed.';
      case 'unreachable': return `Can't connect to ${name()}.`;
      case 'bad_code': return asksCode() ? '' : BAD_CODE; // else it is below the field
      case 'failed': return 'That did not work. Try again.';
      default: return '';
    }
  };

  const codeProblem = () => {
    if (result() === 'no_code') return NO_CODE;
    return result() === 'bad_code' ? BAD_CODE : '';
  };
  const focusCode = () => setTimeout(() => document.querySelector<HTMLElement>('[data-field=code] input')?.focus());

  async function go() {
    if (busy() || !fort()) return;
    const [to, typed] = [fort(), asksCode() ? code().trim() : ''];
    if (asksCode() && !typed) {
      setResult('no_code');
      focusCode();
      return;
    }
    setBusy(true);
    setResult('');
    let end: EnrollResult = 'failed';
    try {
      end = (await enroll(to, typed)).result;
      if (end === 'checking') {
        setResult(end);
        end = (await waitForEnrollment()).result;
      }
    } catch (e) {
      console.error('enroll window:', e);
      end = 'failed';
    }
    setBusy(false);
    setResult(end);
    if (end === 'enrolled' || end === 'managed') return void closeEnrollWindow(); // Settings shows it
    if (end === 'needs_code') setNeedsCode(to);
    if (end === 'needs_code' || (end === 'bad_code' && typed)) focusCode();
  }

  return (
    <main class="enroll-window">
      <header class="enroll-window__header"><h1>Enroll this computer</h1></header>
      <form class="enroll-window__body" novalidate onSubmit={(e) => { e.preventDefault(); void go(); }}>
        <void-field label="Fort">
          <void-select>
            <select disabled={busy()} onChange={(e) => { setFort(e.currentTarget.value); setResult(''); }}>
              <For each={props.forts}>{(f) => <option value={f.id} selected={f.id === fort()}>{f.name}</option>}</For>
            </select>
          </void-select>
        </void-field>
        <p class="enroll-window__text">{name()} gets full control of this computer until it releases it.</p>
        <Show when={asksCode()}>
          <void-field label="Code from an admin" error={codeProblem()} data-field="code">
            <void-input
              type="text" class="enroll-window__code" prop:value={code()} prop:disabled={busy()}
              autocapitalize="characters" autocorrect="off" spellcheck="false" autocomplete="off"
              ref={voidOn('void-input', 'void-input', (e) => { setCode(e.detail.value); setResult(''); })}
            />
          </void-field>
        </Show>
        <p class="enroll-window__problem" role="alert">{message()}</p>
        <button type="submit" hidden />
      </form>
      <footer class="enroll-window__footer">
        <span class="enroll-window__status" role="status">{result() === 'checking' ? 'Checking…' : ''}</span>
        {/* While it is checking, the Fort may have the computer already: closing stops nothing. */}
        <div class="enroll-window__cancel"><Button onPress={() => void closeEnrollWindow()}>{result() === 'checking' ? 'Close' : 'Cancel'}</Button></div>
        <void-button variant="filled" class="enroll-window__go" data-action="enroll" prop:disabled={busy()} ref={voidOn('void-button', 'void-click', () => void go())}>
          {result() === 'unreachable' ? 'Try again' : 'Enroll'}
        </void-button>
      </footer>
    </main>
  );
};

export default EnrollWindow;
