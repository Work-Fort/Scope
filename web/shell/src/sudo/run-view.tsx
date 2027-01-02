// SPDX-License-Identifier: Apache-2.0
/** A request after Approve: how it goes on, what it prints, and how it ended. */
import type { VoidLogView } from '@voidable/ui';
import { Match, Show, Switch, createSignal, onSettled, type Component } from 'solid-js';
import { formatHostDate, isSameHostDay } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import { closeSudoWindow, showSudoRequest, sudoOutput, type SudoRun } from './api';
import { Block } from './block';
import { CopyButton } from './copy-button';
import { Plain } from './plain';
import { OutputReader, elapsed, outcome, shownOutput, type Outcome } from './runs';

/** Between two looks at the output of a command that runs; the second after one that failed. */
export const OUTPUT_MS = 500;
const RETRY_MS = 2_000;
/** Lines that the log keeps. */
const MAX_LINES = 100_000;

/** The time of the approval, with the day if that isn't today. */
export function approvedAt(run: SudoRun, now: number): string {
  const at = new Date(run.approved_at);
  return formatHostDate(at, isSameHostDay(at, new Date(now)) ? { hour: 'numeric', minute: '2-digit' } : undefined);
}

const reducedMotion = '(prefers-reduced-motion: reduce)';

/** Stands still for those who want no motion: the component's own only turns slower. */
const Spinner: Component = () => {
  const media = window.matchMedia(reducedMotion);
  const [still, setStill] = createSignal(media.matches);
  onSettled(() => {
    const changed = () => setStill(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  });
  return (
    <Show when={still()} fallback={<void-spinner size="sm" />}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" data-still>
        <circle cx="12" cy="12" r="10" opacity="0.3" />
        <path d="M12 2a10 10 0 0 1 10 10" />
      </svg>
    </Show>
  );
};

const Icon: Component<{ tone: Outcome['tone'] }> = (props) => (
  // The word beside it says the same.
  <span class="sudo-run-icon" aria-hidden="true">
    <Show when={props.tone !== 'default'} fallback={<Spinner />}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10" />
        <Switch>
          <Match when={props.tone === 'success'}><path d="M8 12.5l2.7 2.7L16 9.5" /></Match>
          <Match when={props.tone === 'error'}><path d="M12 7v6M12 16.5v.01" /></Match>
          <Match when={props.tone === 'neutral'}><path d="M8 12h8" /></Match>
        </Switch>
      </svg>
    </Show>
  </span>
);

/** Voidable's plain alert is grey. */
const alertColor = (tone: Outcome['tone']) => (tone === 'neutral' ? 'default' : tone);

/** How it stands, for the list. */
export const RunState: Component<{ run: SudoRun; now: number }> = (props) => (
  <span class="sudo-run-state" data-tone={outcome(props.run).tone}>
    <Icon tone={outcome(props.run).tone} />
    {outcome(props.run).word}
    {props.run.state === 'running' ? ` ${elapsed(props.run, props.now)}` : ''}
  </span>
);

const Output: Component<{ run: SudoRun }> = (props) => {
  const [text, setText] = createSignal('');
  const [lines, setLines] = createSignal(0);
  const [error, setError] = createSignal('');
  let log!: VoidLogView;
  onSettled(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const id = props.run.id;
    const reader = new OutputReader(
      (stream, offset) => (gone ? Promise.reject(new Error('gone')) : sudoOutput(id, stream, offset)),
      (piece) => log.append(shownOutput(piece)),
    );
    const look = async () => {
      // Before reading: what it printed last is there once it has ended.
      const ended = props.run.state !== 'running';
      let failed = '';
      try {
        await reader.pull();
      } catch (e) {
        failed = String(e);
      }
      if (gone) return;
      setError(failed);
      setText(reader.text);
      setLines(log.lineCount);
      if (!ended || failed) timer = setTimeout(() => void look(), failed ? RETRY_MS : OUTPUT_MS);
    };
    void look();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  });
  return (
    <section data-output>
      <div class="sudo-heading">
        <h2>Output</h2>
        <CopyButton what="output" text={text()} />
      </div>
      <Show when={!text()}>
        <p class="sudo-block sudo-muted" data-no-output>
          {props.run.state === 'running' ? 'No output yet.' : 'No output.'}
        </p>
      </Show>
      <void-log-view
        follow
        max-lines={MAX_LINES}
        aria-label="Output"
        hidden={!text()}
        style={{ '--void-log-view-height': `calc(${Math.max(lines(), 1)} * 1lh + 3 * var(--void-space-2))` }}
        ref={(el) => (log = el as VoidLogView)}
      >
        <void-log-view-body />
        <void-log-view-latest><button type="button" /></void-log-view-latest>
      </void-log-view>
      <Show when={error()}>
        <p class="sudo-error" role="alert">{error()}</p>
      </Show>
    </section>
  );
};

export const RunView: Component<{ run: SudoRun; connected: boolean; fromList: boolean; now: number }> = (props) => {
  const state = () => outcome(props.run);
  const running = () => props.run.state === 'running';
  const time = () => elapsed(props.run, props.now);
  const verb = () => (running() ? 'runs' : props.run.state === 'not_run' ? 'wanted to run' : 'ran');
  return (
    <>
      <header class="sudo-header">
        <h1>
          <Plain text={props.run.requester} /> {verb()} {props.run.is_script ? 'a script' : 'a command'} as root
        </h1>
        <p class="sudo-meta">
          <span>
            On <Plain text={props.run.host} />
          </span>
          <span>You approved it at {approvedAt(props.run, props.now)}</span>
        </p>
      </header>
      <div class="sudo-body">
        {/* No live region: its time changes every second. The window announces the word. */}
        <void-alert color={alertColor(state().tone)} role="group" data-run-state={state().word}>
          <void-alert-description class="sudo-run-line">
            <span class="sudo-run-state" data-tone={state().tone}><Icon tone={state().tone} /></span>
            <span class="sudo-run-word">
              <strong>{state().word}</strong>
              {state().more ? `, ${state().more}` : ''}
            </span>
            <Show when={time()}>
              <span class="sudo-run-time">
                {running() ? '' : state().word === 'Done' ? 'Took ' : 'After '}
                {time()}
              </span>
            </Show>
          </void-alert-description>
        </void-alert>
        <Show when={!props.run.timed_out && props.run.exit_code === null && props.run.reason}>
          {(why) => <p class="sudo-reason" data-reason><Plain text={why()} /></p>}
        </Show>
        <section>
          <h2>Command</h2>
          <Block text={props.run.command} mode="line" label="Command" />
        </section>
        <Output run={props.run} />
      </div>
      <footer class="sudo-footer">
        <Show when={props.fromList}>
          <void-button variant="ghost" ref={voidOn('void-button', 'void-click', () => void showSudoRequest(null))}>
            All Requests
          </void-button>
        </Show>
        <span class="sudo-gap sudo-muted" data-note>
          <Switch>
            <Match when={running() && !props.connected}>The approval service can’t be reached. Trying again…</Match>
            <Match when={running()}>It keeps running when you close this window.</Match>
            <Match when={props.run.result_read}><Plain text={props.run.requester} /> got the result.</Match>
          </Switch>
        </span>
        <void-button variant="outline" data-close ref={voidOn('void-button', 'void-click', () => void closeSudoWindow())}>
          Close
        </void-button>
      </footer>
    </>
  );
};
