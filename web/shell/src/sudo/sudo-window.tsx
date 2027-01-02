// SPDX-License-Identifier: Apache-2.0
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled, type Component } from 'solid-js';
import { formatHostDate, isSameHostDay } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import {
  answerSudoRequest,
  closeSudoWindow,
  dismissSudoNotice,
  onSudoChanged,
  showSudoDevice,
  showSudoJobs,
  showSudoRequest,
  sudoRequest,
  sudoState,
  type SudoDetail,
  type SudoDevice,
  type SudoItem,
  type SudoRun,
  type SudoState,
} from './api';
import { Block } from './block';
import { CopyButton } from './copy-button';
import { highlight, type Code, type Span } from './highlight';
import JobsView from './jobs-view';
import { Plain } from './plain';
import { age, commandLine, countdown, revealed, size } from './reveal';
import { RunState, RunView, approvedAt } from './run-view';
import { outcome } from './runs';

/**
 * Approve does nothing for this long after a request appeared: the window may
 * open by itself right where someone is about to click.
 */
export const ARM_MS = 1_000;

/** Longest command shown in the list; Review shows all of it. */
const LIST_COMMAND = 200;

const RESULTS: Record<string, string> = {
  completed: 'has ended',
  denied: 'was denied',
  expired: 'has expired',
  not_run: 'was approved but not run',
};

/** The spans of a text once they are known: it can be read, and answered, before it has them. */
function useSpans(code: () => Code | null): () => Span[] | null {
  const [colours, setColours] = createSignal<{ text: string; spans: Span[] } | null>(null);
  createEffect(code, (code) =>
    code ? highlight(code, (spans) => setColours({ text: code.text, spans })) : undefined,
  );
  return () => {
    const c = colours();
    return c && c.text === code()?.text ? c.spans : null;
  };
}

const Expiry: Component<{ item: SudoItem; now: number }> = (props) => (
  <Show when={props.item.expires_at !== null}>
    <span class="sudo-countdown" data-countdown>
      {props.item.expires_at! > props.now ? `Expires in ${countdown(props.item.expires_at! - props.now)}` : 'Expired'}
    </span>
  </Show>
);

const Times: Component<{ item: SudoItem; now: number }> = (props) => (
  <>
    <Show when={props.item.created_at !== null}>
      <span title={formatHostDate(new Date(props.item.created_at!))}>Asked {age(props.now - props.item.created_at!)}</span>
    </Show>
    <Expiry item={props.item} now={props.now} />
  </>
);

const Review: Component<{ fort?: string; detail: SudoDetail; item: SudoItem; fromList: boolean; now: number; armed: boolean }> = (props) => {
  const [error, setError] = createSignal('');
  const command = createMemo(() => commandLine(props.detail.argv));
  const commandSpans = useSpans(() => ({ text: command() }));
  const scriptSpans = useSpans(() => {
    const { script, executable, argv } = props.detail;
    // A copy: what the worker gets must be plain data.
    return script === null ? null : { text: script, program: { executable, argv: [...argv] } };
  });
  const place = () => (props.detail.remote ? props.detail.host : 'this computer');
  const expired = () => props.item.expires_at !== null && props.item.expires_at <= props.now;
  const answer = (approve: boolean) => {
    if (props.item.answering || (approve && (!props.armed || expired()))) return;
    setError('');
    answerSudoRequest(props.detail.id, approve).catch((e: unknown) => setError(String(e)));
  };
  return (
    <>
      <header class="sudo-header">
        <h1>
          <Plain text={props.detail.requester} /> wants to run {props.detail.script === null ? 'a command' : 'a script'} as root
        </h1>
        <p class="sudo-meta">
          <span>
            On <Plain text={props.detail.host} />
          </span>
          <Show when={props.detail.remote && props.fort}>
            <span data-sudo-fort>
              Fort <Plain text={props.fort!} />
            </span>
          </Show>
          <Show when={props.detail.remote}>
            {(remote) => (
              <span data-machine>
                Machine ID <Plain text={remote().machine_id} />
              </span>
            )}
          </Show>
          <Times item={props.item} now={props.now} />
        </p>
      </header>
      <div class="sudo-body">
        <Show when={props.item.remote?.flow_refusal}>
          {(why) => (
            <section class="sudo-flow" data-flow-refusal aria-label="Message from Workflows">
              <h2>An earlier answer didn't count</h2>
              <p><Plain text={why()} /></p>
              <p class="sudo-muted">This message comes from Workflows. It is not part of the signed request.</p>
            </section>
          )}
        </Show>
        <Show when={props.detail.warning_texts.length > 0}>
          <section class="sudo-warnings" aria-label="Warnings">
            <h2>{props.detail.warning_texts.length === 1 ? 'Warning' : `${props.detail.warning_texts.length} warnings`}</h2>
            <ul>
              <For each={props.detail.warning_texts}>{(w) => <li><Plain text={w} /></li>}</For>
            </ul>
          </section>
        </Show>
        <section>
          <div class="sudo-heading">
            <h2>Command</h2>
            <CopyButton what="command" text={command()} />
          </div>
          <Block text={command()} mode="line" label="Command" spans={commandSpans()} />
          <dl class="sudo-facts">
            <dt>Program</dt>
            <dd data-program><Plain text={props.detail.executable} /></dd>
            <dt>Folder</dt>
            <dd data-folder><Plain text={props.detail.cwd} /></dd>
          </dl>
        </section>
        <Show when={props.detail.script !== null}>
          <section data-script>
            <div class="sudo-heading">
              <h2>
                Script <small>{size(props.detail.script!)}. This stored copy is what runs.</small>
              </h2>
              <CopyButton what="script" text={props.detail.script!} />
            </div>
            <Block text={props.detail.script!} mode="text" label="Script" spans={scriptSpans()} />
          </section>
        </Show>
        <Show when={props.detail.details !== null}>
          <section data-details>
            <h2>
              Preview <small>{size(props.detail.details!)}. Produced on <Plain text={place()} /> before asking.</small>
            </h2>
            <Block text={props.detail.details!} mode="text" label="Preview produced on the machine" />
          </section>
        </Show>
      </div>
      <footer class="sudo-footer">
        <Show when={error() || props.item.failed}>
          <p class="sudo-error" role="alert">{error() || props.item.failed}</p>
        </Show>
        <void-button
          variant="ghost"
          ref={voidOn('void-button', 'void-click', () => void (props.fromList ? showSudoRequest(null) : closeSudoWindow()))}
        >
          {props.fromList ? 'All Requests' : 'Later'}
        </void-button>
        <span class="sudo-gap" />
        <void-button
          variant="outline"
          data-deny
          prop:disabled={props.item.answering}
          ref={voidOn('void-button', 'void-click', () => answer(false))}
        >
          Deny
        </void-button>
        <void-button
          variant="filled"
          data-approve
          prop:disabled={props.item.answering || !props.armed || expired()}
          ref={voidOn('void-button', 'void-click', () => answer(true))}
        >
          Approve
        </void-button>
      </footer>
    </>
  );
};

const List: Component<{ state: SudoState; now: number }> = (props) => {
  const short = (command: string) =>
    command.length > LIST_COMMAND ? `${revealed(command.slice(0, LIST_COMMAND))}…` : revealed(command);
  const minute = createMemo(() => Math.floor(props.now / 60_000));
  /** What was approved today, and what still runs. */
  const runs = createMemo((): SudoRun[] => {
    const today = new Date(minute() * 60_000);
    return (props.state.runs ?? []).filter((r) => r.state === 'running' || isSameHostDay(new Date(r.approved_at), today));
  });
  return (
    <>
      <header class="sudo-header">
        <h1>Sudo requests</h1>
        <p class="sudo-meta">
          <span>{props.state.runs ? 'New requests first, then what you approved today.' : 'Agents want to run these as root.'}</span>
          <Show when={props.state.device}>
            <void-button size="sm" variant="ghost" data-show-device ref={voidOn('void-button', 'void-click', () => void showSudoDevice())}>
              This Device’s Key
            </void-button>
            <void-button size="sm" variant="ghost" data-show-jobs ref={voidOn('void-button', 'void-click', () => void showSudoJobs())}>
              Fixed Jobs
            </void-button>
          </Show>
        </p>
      </header>
      <div class="sudo-body">
        <For each={props.state.broken ?? []}>
          {(b) => (
            <section class="sudo-notice" data-broken={b.id}>
              <p>
                <strong>A request in Workflows can't be shown</strong>, so it can't be answered here: {b.why}. Its item
                is <code>{revealed(b.id)}</code>.
              </p>
            </section>
          )}
        </For>
        <For each={props.state.notices}>
          {(n) => (
            <section class="sudo-notice" data-notice={n.id}>
              <p>
                <strong>An agent could not be told.</strong> Its request {RESULTS[n.result] ?? 'has ended'}, but it wasn't
                woken: {n.why}. The result stays on this computer, under <code>{revealed(n.id)}</code>.
              </p>
              <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => void dismissSudoNotice(n.id))}>
                Dismiss
              </void-button>
            </section>
          )}
        </For>
        <Show
          when={props.state.requests.length + runs().length > 0}
          fallback={
            <p class="sudo-empty">
              {props.state.connected ? 'No requests are waiting.' : 'The approval service can’t be reached. Trying again…'}
            </p>
          }
        >
          <ul class="sudo-list">
            <For each={props.state.requests}>
              {(r) => (
                <li>
                  <button type="button" data-request={r.id} onClick={() => void showSudoRequest(r.id)}>
                    <code>{short(r.command)}</code>
                    <span class="sudo-meta">
                      <span>
                        {revealed(r.requester)}
                        {r.remote ? ` on ${revealed(r.host)}${props.state.fort ? ` in ${revealed(props.state.fort)}` : ''}` : ''}
                        <Show when={r.created_at !== null}>
                          , <span title={formatHostDate(new Date(r.created_at!))}>asked {age(props.now - r.created_at!)}</span>
                        </Show>
                      </span>
                      <Expiry item={r} now={props.now} />
                      <Show when={r.is_script}><void-badge>Script</void-badge></Show>
                      <Show when={r.remote?.flow_refusal}><void-badge color="warning">Answer again</void-badge></Show>
                      <Show when={r.warnings > 0}>
                        <void-badge color="warning">{r.warnings === 1 ? '1 warning' : `${r.warnings} warnings`}</void-badge>
                      </Show>
                    </span>
                  </button>
                </li>
              )}
            </For>
            <For each={runs()} keyed={(r) => r.id}>
              {(run) => (
                <li>
                  <button type="button" class="sudo-list-run" data-run={run().id} onClick={() => void showSudoRequest(run().id)}>
                    <span>
                      <code>{short(run().command)}</code>
                      <span class="sudo-meta">
                        <span>{revealed(run().requester)}, approved at {approvedAt(run(), props.now)}</span>
                        <Show when={run().is_script}><void-badge>Script</void-badge></Show>
                      </span>
                    </span>
                    <RunState run={run()} now={props.now} />
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </>
  );
};

/** This device's key, to be put on the list of the machines it may approve for. */
const Device: Component<{ device: SudoDevice }> = (props) => {
  const [copied, setCopied] = createSignal('');
  const copy = (what: string, text: string) =>
    navigator.clipboard.writeText(text).then(
      () => setCopied(`${what} copied.`),
      () => setCopied('Copying didn’t work. Select the text instead.'),
    );
  return (
    <>
      <header class="sudo-header">
        <h1>This device’s key</h1>
        <p class="sudo-meta">Servers that have it on their list accept this device’s answers to sudo requests.</p>
      </header>
      <div class="sudo-body">
        <Show when={props.device.hardware === false}>
          <section class="sudo-warnings">
            This phone keeps the key in software, not in secure hardware. Malware on the phone could use it.
          </section>
        </Show>
        <section class="sudo-warnings">
          Don’t add a device where an agent can sign in as you or start programs under your account: it could approve
          its own requests.
        </section>
        <section>
          <h2>Fingerprint</h2>
          <p class="sudo-key sudo-fingerprint" data-fingerprint>
            <For each={props.device.key_id.match(/.{1,4}/g) ?? []}>{(part) => <span>{part}</span>}</For>
          </p>
          <p class="sudo-muted">The server shows it before it adds the key. Compare all of it with this one.</p>
        </section>
        <section>
          <h2>Public key</h2>
          <p class="sudo-key" data-public-key>{props.device.public_key}</p>
          <p class="sudo-muted">On the server, as an admin:</p>
          <p class="sudo-key">sudo workfort-sudo-approver device add USER PUBLIC_KEY</p>
        </section>
      </div>
      <footer class="sudo-footer">
        <void-button variant="ghost" ref={voidOn('void-button', 'void-click', () => void showSudoRequest(null))}>
          All Requests
        </void-button>
        <span class="sudo-gap sudo-muted" role="status">{copied()}</span>
        <void-button
          variant="filled"
          ref={voidOn('void-button', 'void-click', () => void copy('Public key', props.device.public_key))}
        >
          Copy Public Key
        </void-button>
      </footer>
    </>
  );
};

/** The open requests and the approved ones, or one of them. What it shows is decided in native code. */
const SudoWindow: Component = () => {
  const [state, setState] = createSignal<SudoState | null>(null);
  const [detail, setDetail] = createSignal<SudoDetail | null>(null);
  const [now, setNow] = createSignal(Date.now());
  const [armed, setArmed] = createSignal(false);
  let latest = 0;
  let arming: ReturnType<typeof setTimeout> | undefined;

  const load = async () => {
    const mine = ++latest;
    try {
      const next = await sudoState();
      if (mine === latest) setState(next);
    } catch (e) {
      console.error('sudo requests:', e);
    }
  };

  const reviewed = createMemo(() => {
    const view = state()?.view;
    return view?.kind === 'review' ? view.id : null;
  });
  createEffect(reviewed, (id) => {
    clearTimeout(arming);
    setArmed(false);
    setDetail(null);
    if (id === null) return;
    void sudoRequest(id).then(
      (d) => {
        if (reviewed() !== id) return;
        setDetail(d);
        // Counted from when it can be read.
        arming = setTimeout(() => setArmed(true), ARM_MS);
      },
      (e: unknown) => console.error('sudo request:', e),
    );
  });

  onSettled(() => {
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    let stop: (() => void) | undefined;
    let gone = false;
    void onSudoChanged(() => void load()).then((unlisten) => {
      if (gone) return unlisten();
      stop = unlisten;
      void load();
    });
    return () => {
      gone = true;
      clearInterval(clock);
      stop?.();
    };
  });
  onCleanup(() => clearTimeout(arming));

  const item = () => state()?.requests.find((r) => r.id === reviewed());
  /** What the window shows of a request once it is approved. */
  const run = createMemo(() => (item() ? undefined : state()?.runs?.find((r) => r.id === reviewed())));
  const fromList = () => {
    const view = state()?.view;
    return view?.kind === 'review' && view.from_list;
  };

  return (
    <main class="sudo-window">
      {/* Always there, so that a change is announced, and without the time, which changes every second. */}
      <p class="sudo-announce" role="status">{run() ? outcome(run()!).word : ''}</p>
      <Show when={state()}>
        {(s) => (
          <Show
            when={reviewed() !== null}
            fallback={
              <Show
                when={s().view?.kind === 'device' && s().device}
                fallback={
                  <Show when={s().view?.kind === 'jobs' && s().jobs} fallback={<List state={s()} now={now()} />}>
                    {(jobs) => <JobsView jobs={jobs()} now={now()} />}
                  </Show>
                }
              >
                {(device) => <Device device={device()} />}
              </Show>
            }
          >
            <Show
              when={item() && detail()?.id === reviewed()}
              fallback={
                <Show
                  when={run()?.id}
                  keyed
                  fallback={
                    <p class="sudo-empty">
                      {s().connected ? 'Loading…' : 'The approval service can’t be reached. Trying again…'}
                    </p>
                  }
                >
                  <RunView run={run()!} connected={s().connected} fromList={Boolean(fromList())} now={now()} />
                </Show>
              }
            >
              <Review fort={state()?.fort} detail={detail()!} item={item()!} fromList={Boolean(fromList())} now={now()} armed={armed()} />
            </Show>
          </Show>
        )}
      </Show>
    </main>
  );
};

export default SudoWindow;
