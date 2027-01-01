// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onSettled, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../access/parts';
import { voidOn } from '../lib/void-events';
import {
  addPrinter, allowControl, closePrinterWindow, findPrinters, type FoundPrinter, type PrinterResult, type PrinterWindowState,
} from './api';

const PROBLEMS = {
  host: 'No printer found at this address.',
  name: 'Enter a name without an address or serial number.',
  access_code: 'Enter the access code.',
  storage: 'Enter a valid address.',
};
type Problem = PrinterResult['problem'];

const Field: Component<{
  name: Exclude<Problem, ''>; label: string; value: string; problem: Problem; secret?: boolean; hint?: string; onInput: (value: string) => void;
}> = (props) => (
  <void-field label={props.label} error={props.problem && props.problem === props.name ? PROBLEMS[props.name] : ''} data-field={props.name}>
    <void-input
      type={props.secret ? 'password' : 'text'} prop:value={props.value}
      autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off"
      ref={voidOn('void-input', 'void-input', (e) => props.onInput(e.detail.value))}
    />
    <Show when={props.hint}><void-field-helper>{props.hint}</void-field-helper></Show>
  </void-field>
);

/** The frame of both windows: a title, what is asked, and the two answers. */
const Ask: Component<{
  title: string; action: string; run: () => Promise<PrinterResult>; onProblem: (p: Problem) => void; children: JSX.Element;
}> = (props) => {
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  async function run() {
    if (busy()) return;
    setBusy(true);
    setFailed(false);
    props.onProblem('');
    try {
      const { problem } = await props.run();
      props.onProblem(problem);
      if (problem) document.querySelector<HTMLElement>(`[data-field=${problem}] input`)?.focus();
    } catch (e) {
      console.error('printer window:', e);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main class="printer-window">
      <form class="printer-window__body" novalidate onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <h1>{props.title}</h1>
        {props.children}
        <button type="submit" hidden />
      </form>
      <footer class="printer-window__footer">
        <p class="printer-window__failed" role="alert">{failed() ? 'Something went wrong.' : ''}</p>
        <Button onPress={() => void closePrinterWindow()}>Cancel</Button>
        <Button variant="filled" disabled={busy()} onPress={() => void run()}>{props.action}</Button>
      </footer>
    </main>
  );
};

const AddPrinter: Component = () => {
  /** null while the network is asked. */
  const [found, setFound] = createSignal<FoundPrinter[] | null>([]);
  const [host, setHost] = createSignal('');
  const [name, setName] = createSignal('');
  const [code, setCode] = createSignal('');
  const [problem, setProblem] = createSignal<Problem>('');

  async function find() {
    setFound(null);
    setFound(await findPrinters().catch((e: unknown) => {
      console.error('find printers:', e);
      return [];
    }));
  }
  onSettled(() => void find());

  function choose(p: FoundPrinter) {
    setHost(p.host);
    setName(p.name || p.model);
    setProblem('');
  }

  return (
    <Ask title="Add a 3D printer" action="Add printer" onProblem={setProblem} run={() => addPrinter(host().trim(), name(), code().trim())}>
      <Show when={found()?.length}>
        <void-radio-group
          aria-label="Printers on your network" name="printers" prop:value={host()}
          ref={voidOn('void-radio-group', 'void-change', (e) => {
            const p = found()?.find((f) => f.host === e.detail.value);
            if (p) choose(p);
          })}
        >
          <For each={found()!}>
            {(p) => <void-radio value={p.host} data-found={p.host}>{p.name || p.model} ({p.host})</void-radio>}
          </For>
        </void-radio-group>
      </Show>
      <div class="printer-window__find">
        <Button disabled={!found()} onPress={() => void find()}>{found() ? 'Search again' : 'Searching'}</Button>
      </div>
      <Field name="host" label="Printer address" value={host()} problem={problem()} onInput={(v) => { setHost(v); setProblem(''); }} />
      <Field name="name" label="Name" value={name()} problem={problem()} onInput={(v) => { setName(v); setProblem(''); }} />
      <Field name="access_code" label="Access code" secret value={code()} problem={problem()} onInput={(v) => { setCode(v); setProblem(''); }} />
      <p class="printer-window__note">Printer addresses and access codes stay on this computer.</p>
    </Ask>
  );
};

const AllowControl: Component<{ control: NonNullable<PrinterWindowState['control']> }> = (props) => {
  const [storage, setStorage] = createSignal(props.control.storage.join(', '));
  const [problem, setProblem] = createSignal<Problem>('');
  return (
    <Ask
      title={`Allow control of ${props.control.name}?`} action="Allow control" onProblem={setProblem}
      run={() => allowControl(storage().split(/[\s,]+/).filter(Boolean))}
    >
      <p class="printer-window__note" data-fort>Fort: {props.control.fort_name}</p>
      <p class="printer-window__note">Turning this on lets your Fort send prints and stop the printer.</p>
      <Field
        name="storage" label="Trusted storage address (optional)" value={storage()} problem={problem()}
        hint="Only needed if your Fort keeps files on your own network."
        onInput={(v) => { setStorage(v); setProblem(''); }}
      />
    </Ask>
  );
};

const PrinterWindow: Component<{ control: PrinterWindowState['control'] }> = (props) => (
  <Show when={props.control} fallback={<AddPrinter />}>
    {(control) => <AllowControl control={control()} />}
  </Show>
);

export default PrinterWindow;
