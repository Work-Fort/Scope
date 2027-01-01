// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onSettled, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../access/parts';
import { voidOn } from '../lib/void-events';
import {
  addPrinter, closePrinterWindow, editPrinter, findPrinters, reconnectPrinter, saveCode, updateCode,
  type FoundPrinter, type PrinterInWindow, type PrinterResult, type PrinterWindowState,
} from './api';

type Problem = PrinterResult['problem'];
const PROBLEMS: Record<Exclude<Problem, '' | 'unreachable'>, string> = {
  host: 'No printer found at this address.',
  name: 'Enter a name without an address or serial number.',
  access_code: 'Enter the access code.',
  storage: 'Enter a valid address.',
  refused: 'The printer did not accept this code. Check it on the printer, then try again.',
  other: 'A different printer answered. Check which printer is connected.',
  busy: 'Too many programs are connected to the printer.',
};
type FieldName = 'host' | 'name' | 'access_code' | 'storage';
/** The field that a problem shows at: what the printer said is about the access code. */
const fieldOf = (p: Problem): FieldName | '' => (p === 'refused' || p === 'other' || p === 'busy' || p === 'unreachable' ? 'access_code' : p);

const BAMBU = 'bambu_lan';
/**
 * Where a printer shows its access code. Bambu Lab's menus differ by series, and these are the names in them
 * (https://wiki.bambulab.com/en/knowledge-sharing/enable-lan-mode).
 */
function codeHelp(printer?: { driver: string; model: string }): string {
  const model = printer?.driver === BAMBU ? printer.model.replace('Bambu Lab ', '') : '';
  if (printer?.driver === 'elegoo_cc2') return 'On the printer, open the Device screen. The code is under LAN-Only Mode.';
  if (/^P1/.test(model)) return 'On the printer, open Settings, then WLAN. The code is under LAN Only Mode.';
  if (/^A/.test(model)) return 'On the printer, open Settings, then LAN Only Mode. Turn it on to see the code.';
  if (/^(X|H|P2)/.test(model)) return 'On the printer, open Settings. The code is under LAN Only.';
  return 'You find it in the network settings on the printer.';
}

const REPLACED = 'A different printer answered. Only continue if you reset or replaced this printer yourself.';
/** A replaced Bambu Lab printer has another serial number, which connecting again does not accept. */
const REPLACED_BAMBU =
  'A different printer answered. Only continue if you reset this printer yourself. If you replaced it, remove it here and add the new one.';

const Field: Component<{
  name: FieldName; label: string; value: string; problem: Problem; hint?: string; warning?: string; code?: boolean;
  onInput: (value: string) => void;
}> = (props) => {
  const error = () => (props.problem && props.problem !== 'unreachable' && fieldOf(props.problem) === props.name ? PROBLEMS[props.problem] : '');
  return (
    <void-field label={props.label} error={error()} data-field={props.name}>
      <void-input
        type="text" class={{ 'printer-window__code': props.code }} prop:value={props.value}
        autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off"
        ref={voidOn('void-input', 'void-input', (e) => props.onInput(e.detail.value))}
      />
      <Show when={props.warning || props.hint}>
        <void-field-helper><span class={{ 'printer-window__warning': !!props.warning }} role={props.warning ? 'alert' : undefined}>{props.warning || props.hint}</span></void-field-helper>
      </Show>
    </void-field>
  );
};

/** Runs what a window does, one thing at a time. */
function createRun() {
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [problem, setProblem] = createSignal<Problem>('');
  async function run(command: () => Promise<PrinterResult>) {
    if (busy()) return;
    setBusy(true);
    setFailed(false);
    setProblem('');
    try {
      const { problem } = await command();
      setProblem(problem);
      if (problem) document.querySelector<HTMLElement>(`[data-field=${fieldOf(problem)}] input`)?.focus();
    } catch (e) {
      console.error('printer window:', e);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return { busy, failed, problem, clear: () => setProblem(''), run };
}
type Run = ReturnType<typeof createRun>;

/** The frame of every window: a title, what is asked, and the answers. */
const Ask: Component<{
  title: string; about?: string; of: Run; submit: () => void; compact?: boolean; left?: JSX.Element; actions: JSX.Element; children: JSX.Element;
}> = (props) => (
  <main class={['printer-window', { 'printer-window--compact': props.compact }]}>
    <header class="printer-window__header">
      <h1>{props.title}</h1>
      <Show when={props.about}><p class="printer-window__note" data-about>{props.about}</p></Show>
    </header>
    <form class="printer-window__body" novalidate onSubmit={(e) => { e.preventDefault(); props.submit(); }}>
      {props.children}
      <p class="printer-window__failed" role="alert">{props.of.failed() ? 'That did not work. Try again.' : ''}</p>
      <button type="submit" hidden />
    </form>
    <footer class="printer-window__footer">
      <div class="printer-window__left">{props.left}</div>
      <Button onPress={() => void closePrinterWindow()}>Cancel</Button>
      {props.actions}
    </footer>
  </main>
);

/** A choice with a line about it. */
const Choice: Component<{ value: string; label: string; caption: string }> = (props) => (
  <div class="printer-window__choice">
    <void-radio value={props.value} aria-describedby={`about-${props.value}`} data-choice={props.value}>{props.label}</void-radio>
    <p id={`about-${props.value}`} class="printer-window__note printer-window__caption">{props.caption}</p>
  </div>
);

const AddPrinter: Component = () => {
  const of = createRun();
  /** null while the network is asked. */
  const [found, setFound] = createSignal<FoundPrinter[] | null>(null);
  const [host, setHost] = createSignal('');
  const [name, setName] = createSignal('');
  const [code, setCode] = createSignal('');

  async function find() {
    setFound(null);
    setFound(await findPrinters().catch((e: unknown) => {
      console.error('find printers:', e);
      return [];
    }));
  }
  onSettled(() => void find());

  const chosen = () => found()?.find((p) => p.host === host());
  function choose(p: FoundPrinter) {
    setHost(p.host);
    setName(p.name || p.model);
    of.clear();
  }
  const add = () => void of.run(() => addPrinter(host().trim(), name(), code().trim()));

  return (
    <Ask
      title="Add a 3D printer" of={of} submit={add}
      left={<Button disabled={!found()} onPress={() => void find()}>{found() ? 'Search again' : 'Searching…'}</Button>}
      actions={<Button variant="filled" disabled={of.busy()} onPress={add}>Add printer</Button>}
    >
      <Show when={found()?.length}>
        <section class="printer-window__found">
          <h2 id="found">Found on your network</h2>
          <void-radio-group
            aria-labelledby="found" name="printers" prop:value={host()}
            ref={voidOn('void-radio-group', 'void-change', (e) => {
              const p = found()?.find((f) => f.host === e.detail.value);
              if (p) choose(p);
            })}
          >
            <For each={found()!}>{(p) => <Choice value={p.host} label={p.model} caption={p.host} />}</For>
          </void-radio-group>
        </section>
      </Show>
      <Show when={found()?.length === 0}>
        <p class="printer-window__note" role="status" data-none-found>No printer found. Turn it on, or enter its address.</p>
      </Show>
      <Field name="host" label="Printer address" code value={host()} problem={of.problem()} onInput={(v) => { setHost(v); of.clear(); }} />
      <Field name="name" label="Name" value={name()} problem={of.problem()} onInput={(v) => { setName(v); of.clear(); }} />
      <Field
        name="access_code" label="Access code" code hint={codeHelp(chosen())} value={code()} problem={of.problem()}
        onInput={(v) => { setCode(v); of.clear(); }}
      />
    </Ask>
  );
};

const EditPrinter: Component<{ printer: PrinterInWindow }> = (props) => {
  const of = createRun();
  const [control, setControl] = createSignal(props.printer.allow_control);
  const [storage, setStorage] = createSignal(props.printer.storage.join(', '));
  const save = () => void of.run(() => editPrinter(control(), control() ? storage().split(/[\s,]+/).filter(Boolean) : []));
  const printCaption = () =>
    `Also send prints, pause them and stop the printer.${control() && props.printer.driver === BAMBU ? ' This Bambu Lab printer needs Developer Mode for that. Turn it on at the printer. It then no longer connects to Bambu Cloud.' : ''}`;
  return (
    <Ask
      title={`What the Fort can do with ${props.printer.name}`} about={`Fort: ${props.printer.fort_name}`} of={of} submit={save}
      actions={<Button variant="filled" disabled={of.busy()} onPress={save}>Save</Button>}
    >
      <void-radio-group
        aria-label="What the Fort can do" name="control" prop:value={control() ? 'control' : 'watch'}
        ref={voidOn('void-radio-group', 'void-change', (e) => { setControl(e.detail.value === 'control'); of.clear(); })}
      >
        <Choice value="watch" label="Watch only" caption="See what the printer is doing." />
        <Choice value="control" label="Print and stop" caption={printCaption()} />
      </void-radio-group>
      <Show when={control()}>
        <Field
          name="storage" label="Storage address (optional)" value={storage()} problem={of.problem()}
          hint="Only needed if your Fort keeps its files on your own network."
          onInput={(v) => { setStorage(v); of.clear(); }}
        />
      </Show>
    </Ask>
  );
};

/** A new access code, for the same printer or, with `reconnect`, for the one that answers now. It is tried before the old one goes. */
const AccessCode: Component<{ printer: PrinterInWindow; reconnect: boolean }> = (props) => {
  const of = createRun();
  const [code, setCode] = createSignal('');
  const offline = () => of.problem() === 'unreachable';
  const go = () => void of.run(() => (props.reconnect ? reconnectPrinter : updateCode)(code().trim()));
  const action = () => (offline() ? 'Try again' : props.reconnect ? 'Connect again' : 'Update');
  onSettled(() => void customElements.whenDefined('void-input').then(() => setTimeout(() => document.querySelector<HTMLElement>('[data-field=access_code] input')?.focus())));
  return (
    <Ask
      title={props.reconnect ? 'Connect to this printer again?' : 'Update access code'} about={props.printer.name} compact of={of} submit={go}
      actions={
        <>
          <Show when={offline() && !props.reconnect}>
            <Button onPress={() => void of.run(() => saveCode(code().trim()))}>Save anyway</Button>
          </Show>
          <void-button
            variant="filled" color={props.reconnect ? 'caution' : 'default'} data-action="try-code" prop:disabled={of.busy()}
            ref={voidOn('void-button', 'void-click', go)}
          >
            {of.busy() ? 'Connecting…' : action()}
          </void-button>
        </>
      }
    >
      <Show when={props.reconnect}>
        <p class="printer-window__text">{props.printer.driver === BAMBU ? REPLACED_BAMBU : REPLACED}</p>
      </Show>
      <Field
        name="access_code" label={props.reconnect ? 'Access code' : 'New access code'} code hint={codeHelp(props.printer)} value={code()} problem={of.problem()}
        warning={!offline() ? '' : props.reconnect
          ? 'Printer not reachable. Turn it on and try again.'
          : 'Printer not reachable. Turn it on and try again, or save the code now. It is used as soon as the printer is back.'}
        onInput={(v) => { setCode(v); of.clear(); }}
      />
    </Ask>
  );
};

const PrinterWindow: Component<{ state: PrinterWindowState }> = (props) => (
  <Show when={props.state.printer} fallback={<AddPrinter />}>
    {(printer) => (
      <Show when={props.state.task !== 'edit'} fallback={<EditPrinter printer={printer()} />}>
        <AccessCode printer={printer()} reconnect={props.state.task === 'reconnect'} />
      </Show>
    )}
  </Show>
);

export default PrinterWindow;
