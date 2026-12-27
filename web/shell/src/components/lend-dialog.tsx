// SPDX-License-Identifier: Apache-2.0
/** Lend a shared phone to an agent or a running job, and extend a loan. */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Component } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { Banner, Button, Search, Segments } from '../access/parts';
import {
  DURATIONS, endText, extendedEnd, findTargets, holderName, lend, loadAgents, loadJobs, loanEnd, mayWake, type Target,
} from '../lib/lending';
import { readLoanMinutes } from '../lib/loan-duration';
import { extendDeviceLoan, type DeviceBridgeDevice } from '../lib/mobile';
import { voidOn } from '../lib/void-events';

/** At most this many targets are in the document. */
const SHOWN = 5;
type Kind = Target['kind'];
const NOUN: Record<Kind, string> = { agent: 'agents', job: 'running jobs' };

/** Commands reject with a string, everything else with an Error. */
export const reason = (e: unknown): string => (typeof e === 'string' ? e : e instanceof Error ? e.message : 'Something went wrong.');

export const Frame: Component<{ title: string; size?: 'lg'; onClose: () => void; children: JSX.Element; actions: JSX.Element }> = (props) => (
  // In a portal, so that its events don't reach the Settings dialog.
  <Portal>
    <void-dialog
      prop:open={true} size={props.size} class="lend-dialog"
      ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) props.onClose(); })}
    >
      <void-dialog-title>{props.title}</void-dialog-title>
      <void-dialog-body><div class="lend-dialog__stack">{props.children}</div></void-dialog-body>
      <void-dialog-actions>{props.actions}</void-dialog-actions>
    </void-dialog>
  </Portal>
);

type List = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; targets: Target[] };

export const LendDialog: Component<{ device: DeviceBridgeDevice; onClose: () => void }> = (props) => {
  const stop = new AbortController();
  onCleanup(() => stop.abort());

  const [kind, setKind] = createSignal<Kind>('agent');
  const [text, setText] = createSignal('');
  const [pickedId, setPickedId] = createSignal('');
  const [minutes, setMinutes] = createSignal(readLoanMinutes());
  const [lists, setLists] = createSignal<Partial<Record<Kind, List>>>({});
  /** By team: whether the user may wake its agents. Missing while Hive is asked. */
  const [wakes, setWakes] = createSignal<Record<string, boolean>>({});
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');

  const put = (k: Kind, list: List) => { if (!stop.signal.aborted) setLists((all) => ({ ...all, [k]: list })); };
  function load(k: Kind) {
    put(k, { state: 'loading' });
    (k === 'agent' ? loadAgents : loadJobs)(stop.signal).then(
      (targets) => put(k, { state: 'ready', targets }),
      (e) => put(k, { state: 'failed', message: reason(e) }),
    );
  }
  const started = new Set<Kind>();
  createEffect(kind, (k) => { if (!started.has(k)) { started.add(k); load(k); } });

  const list = (): List => lists()[kind()] ?? { state: 'loading' };
  const all = () => { const l = list(); return l.state === 'ready' ? l.targets : []; };
  const failure = () => { const l = list(); return l.state === 'failed' ? l.message : ''; };
  const found = createMemo(() => findTargets(all(), text()));
  const shown = createMemo(() => found().slice(0, SHOWN));
  const picked = () => all().find((t) => t.id === pickedId());
  const cannotWake = (t: Target) => t.asleep && wakes()[t.teamId] === false;

  // Ask only for the teams of the sleeping agents in view.
  const asked = new Set<string>();
  createEffect(
    () => [...new Set(shown().filter((t) => t.asleep).map((t) => t.teamId))],
    (teams) => {
      for (const team of teams) {
        if (asked.has(team)) continue;
        asked.add(team);
        // When Hive can't say, waking is tried and Hive decides then.
        mayWake(team, stop.signal).catch(() => true).then((ok) => {
          if (!stop.signal.aborted) setWakes((w) => ({ ...w, [team]: ok }));
        });
      }
    },
  );

  const count = () => {
    if (list().state !== 'ready') return `Loading ${NOUN[kind()]}…`;
    const n = found().length;
    if (!n) return text().trim() ? `No ${NOUN[kind()]} match.` : `There are no ${NOUN[kind()]}.`;
    if (n > SHOWN) return `Showing ${SHOWN} of ${n.toLocaleString()} ${NOUN[kind()]}. ${text().trim() ? 'Keep typing' : 'Search'} to find the others.`;
    return n === 1 ? `1 ${NOUN[kind()].slice(0, -1)}` : `${n} ${NOUN[kind()]}`;
  };
  const about = (t: Target) => {
    if (!t.asleep) return t.about;
    return cannotWake(t) ? `${t.about}. Asleep, and you may not wake it.` : `${t.about}. Asleep; lending wakes it.`;
  };
  const ready = () => { const t = picked(); return !!t && !cannotWake(t) && !busy(); };

  async function submit() {
    const to = picked();
    const id = props.device.device_id;
    if (!to || !ready()) return;
    if (!id) return void setError('This phone is no longer shared with the fort.');
    setBusy(true);
    setError('');
    try {
      await lend(id, to, Number(minutes()), stop.signal);
      if (!stop.signal.aborted) props.onClose();
    } catch (e) {
      if (stop.signal.aborted) return;
      setError(reason(e));
      setBusy(false);
    }
  }
  const action = () => {
    const to = picked();
    if (!to) return 'Lend';
    if (busy()) return to.asleep ? `Waking ${to.name}…` : 'Lending…';
    return `Lend to ${to.name}`;
  };

  return (
    <Frame
      title={`Lend ${props.device.label}`} size="lg" onClose={() => props.onClose()}
      actions={<>
        <Button variant="ghost" onPress={() => props.onClose()}>Cancel</Button>
        <Button variant="filled" disabled={!ready()} onPress={() => void submit()}>{action()}</Button>
      </>}
    >
      <Segments
        label="Lend to" size="md" value={kind()}
        onChange={(k) => { setKind(k as Kind); setPickedId(''); setError(''); }}
        options={[{ value: 'agent', label: 'An agent' }, { value: 'job', label: 'A running job' }]}
      />
      <Search
        label={all().length ? `Search ${all().length.toLocaleString()} ${NOUN[kind()]}` : `Search ${NOUN[kind()]}`}
        onInput={(q) => { setText(q); setPickedId(''); }}
      />
      <div class="lend-dialog__group lend-dialog__results">
        <Show
          when={!failure()}
          fallback={<>
            <Banner color="error">Could not load the {NOUN[kind()]}. {failure()}</Banner>
            <div><Button size="sm" onPress={() => load(kind())}>Try again</Button></div>
          </>}
        >
          {/* A new group per search: the group keeps radios that were removed from it (Voidable wi_1b4484c1). */}
          <For each={[`${kind()} ${text()} ${list().state}`]}>
            {() => (
              <void-radio-group
                aria-label={kind() === 'agent' ? 'Agents' : 'Running jobs'} prop:value={pickedId()} prop:disabled={busy()}
                ref={voidOn('void-radio-group', 'void-change', (e) => { setPickedId(e.detail.value); setError(''); })}
              >
                <For each={shown()} keyed={(t) => t.id}>
                  {(t) => (
                    <void-radio value={t().id} prop:disabled={cannotWake(t())} data-lend-target={t().id}>
                      <span class="lend-dialog__target">
                        <span>{t().name}</span>
                        <span data-void-type="caption">{about(t())}</span>
                      </span>
                    </void-radio>
                  )}
                </For>
              </void-radio-group>
            )}
          </For>
          <p class="lend-dialog__quiet" aria-live="polite" data-lend-count>{count()}</p>
        </Show>
      </div>
      <div class="lend-dialog__group">
        <span class="lend-dialog__label">For how long</span>
        <Segments label="For how long" size="md" value={minutes()} options={DURATIONS} onChange={setMinutes} />
        <p class="lend-dialog__quiet">
          Until {endText(new Date(Date.now() + Number(minutes()) * 60_000))}. You can take it back at any time.
          {kind() === 'job' ? ' It also ends when the job ends.' : ' It also ends when the agent goes to sleep.'}
        </p>
      </div>
      <Show when={error()}><div role="alert" data-lend-error><Banner color="error">{error()}</Banner></div></Show>
    </Frame>
  );
};

export const ExtendDialog: Component<{ device: DeviceBridgeDevice; onClose: () => void }> = (props) => {
  const [minutes, setMinutes] = createSignal(readLoanMinutes());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const lease = () => props.device.lease;
  const now = () => {
    const l = lease();
    if (!l) return 'Nobody has this phone any more.';
    const end = loanEnd(l);
    return `${holderName(l) || 'Someone'} has it${end ? ` until ${endText(end)}` : ''}.`;
  };

  async function submit() {
    const l = lease();
    const id = props.device.device_id;
    if (!l || !id || busy()) return;
    setBusy(true);
    setError('');
    try {
      await extendDeviceLoan(id, l.lease_id, Number(minutes()) * 60);
      props.onClose();
    } catch (e) {
      setError(reason(e));
      setBusy(false);
    }
  }

  return (
    <Frame
      title={`Extend ${props.device.label}`} onClose={() => props.onClose()}
      actions={<>
        <Button variant="ghost" onPress={() => props.onClose()}>Cancel</Button>
        <Button variant="filled" disabled={busy() || !lease()} onPress={() => void submit()}>{busy() ? 'Extending…' : 'Extend'}</Button>
      </>}
    >
      <p>{now()}</p>
      <Show when={lease()}>
        {(l) => (
          <div class="lend-dialog__group">
            <span class="lend-dialog__label">Add</span>
            <Segments label="Add" size="md" value={minutes()} options={DURATIONS} onChange={setMinutes} />
            <p class="lend-dialog__quiet">
              New end: {endText(extendedEnd(l(), Number(minutes())))}. A loan can run at most 7 days from now.
            </p>
          </div>
        )}
      </Show>
      <Show when={error()}><div role="alert" data-lend-error><Banner color="error">{error()}</Banner></div></Show>
    </Frame>
  );
};
