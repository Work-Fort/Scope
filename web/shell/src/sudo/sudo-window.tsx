// SPDX-License-Identifier: Apache-2.0
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled, type Component } from 'solid-js';
import { listenTauri } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import {
  SUDO_CHANGED_EVENT,
  answerSudoRequest,
  closeSudoWindow,
  dismissSudoNotice,
  showSudoRequest,
  sudoRequest,
  sudoState,
  type SudoDetail,
  type SudoItem,
  type SudoState,
} from './api';
import { age, blocks, commandLine, countdown, reveal, revealed, size, type RevealMode } from './reveal';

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

/** Text an agent wrote, as plain text with its hidden characters made visible. */
const Plain: Component<{ text: string; mode?: RevealMode }> = (props) => (
  <span class="sudo-plain">
    <For each={reveal(props.text, props.mode ?? 'line')}>
      {(p) => (p.hidden ? <mark class="sudo-hidden">{p.text}</mark> : <>{p.text}</>)}
    </For>
  </span>
);

/** The same for long texts, in blocks that are only laid out when in view. */
const Block: Component<{ text: string; mode: RevealMode; label: string }> = (props) => (
  <div class="sudo-block" role="region" aria-label={props.label} tabindex="0">
    <Show when={props.text} fallback={<span class="sudo-muted">(empty)</span>}>
      <For each={blocks(props.text, props.mode)}>
        {(block) => (
          <div class="sudo-chunk">
            <For each={block}>
              {(p) => (p.hidden ? <mark class="sudo-hidden">{p.text}</mark> : <>{p.text}</>)}
            </For>
          </div>
        )}
      </For>
    </Show>
  </div>
);

const Times: Component<{ item: SudoItem; now: number }> = (props) => (
  <>
    <Show when={props.item.created_at !== null}>
      <span title={new Date(props.item.created_at!).toLocaleString()}>Asked {age(props.now - props.item.created_at!)}</span>
    </Show>
    <Show when={props.item.expires_at !== null}>
      <span class="sudo-countdown" data-countdown>
        {props.item.expires_at! > props.now ? `Expires in ${countdown(props.item.expires_at! - props.now)}` : 'Expired'}
      </span>
    </Show>
  </>
);

const Review: Component<{ detail: SudoDetail; item: SudoItem; fromList: boolean; now: number; armed: boolean }> = (props) => {
  const [error, setError] = createSignal('');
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
          <Times item={props.item} now={props.now} />
        </p>
      </header>
      <div class="sudo-body">
        <Show when={props.detail.warning_texts.length > 0}>
          <section class="sudo-warnings" aria-label="Warnings">
            <h2>{props.detail.warning_texts.length === 1 ? 'Warning' : `${props.detail.warning_texts.length} warnings`}</h2>
            <ul>
              <For each={props.detail.warning_texts}>{(w) => <li><Plain text={w} /></li>}</For>
            </ul>
          </section>
        </Show>
        <section>
          <h2>Command</h2>
          <Block text={commandLine(props.detail.argv)} mode="line" label="Command" />
          <dl class="sudo-facts">
            <dt>Program</dt>
            <dd data-program><Plain text={props.detail.executable} /></dd>
            <dt>Folder</dt>
            <dd data-folder><Plain text={props.detail.cwd} /></dd>
          </dl>
        </section>
        <Show when={props.detail.script !== null}>
          <section data-script>
            <h2>
              Script <small>{size(props.detail.script!)}. This stored copy is what runs.</small>
            </h2>
            <Block text={props.detail.script!} mode="text" label="Script" />
          </section>
        </Show>
        <Show when={props.detail.details !== null}>
          <section data-details>
            <h2>
              Preview <small>{size(props.detail.details!)}. Produced on this computer before asking.</small>
            </h2>
            <Block text={props.detail.details!} mode="text" label="Preview produced on this computer" />
          </section>
        </Show>
      </div>
      <footer class="sudo-footer">
        <Show when={error()}>
          <p class="sudo-error" role="alert">{error()}</p>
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
  return (
    <>
      <header class="sudo-header">
        <h1>Sudo requests</h1>
        <p class="sudo-meta">Agents on this computer want to run these as root.</p>
      </header>
      <div class="sudo-body">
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
          when={props.state.requests.length > 0}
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
                      <span>{revealed(r.requester)}</span>
                      <Times item={r} now={props.now} />
                      <Show when={r.is_script}><void-badge>Script</void-badge></Show>
                      <Show when={r.warnings > 0}>
                        <void-badge color="warning">{r.warnings === 1 ? '1 warning' : `${r.warnings} warnings`}</void-badge>
                      </Show>
                    </span>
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

/** The open requests, or one of them. What it shows is decided in Rust. */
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
    void listenTauri(SUDO_CHANGED_EVENT, () => void load()).then((unlisten) => {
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
  const fromList = () => {
    const view = state()?.view;
    return view?.kind === 'review' && view.from_list;
  };

  return (
    <main class="sudo-window">
      <Show when={state()}>
        {(s) => (
          <Show when={reviewed() !== null} fallback={<List state={s()} now={now()} />}>
            <Show
              when={item() && detail()?.id === reviewed()}
              fallback={
                <p class="sudo-empty">
                  {s().connected ? 'Loading…' : 'The approval service can’t be reached. Trying again…'}
                </p>
              }
            >
              <Review detail={detail()!} item={item()!} fromList={Boolean(fromList())} now={now()} armed={armed()} />
            </Show>
          </Show>
        )}
      </Show>
    </main>
  );
};

export default SudoWindow;
