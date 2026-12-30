// SPDX-License-Identifier: Apache-2.0
/** Lend a shared phone to an agent or a running job, and extend a loan. */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Component } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { Banner, Button, Choice, Search, Segments } from '../access/parts';
import {
  durationsFor, endOf, endText, extendedEnd, findTargets, holderName, isSerial, lend, loadAgents, loadJobs, loanEnd, loanFor, mayWake, nounOf,
  type Target,
} from '../lib/lending';
import { readLoanDuration } from '../lib/loan-duration';
import { extendDeviceLoan, hostHas, lendDeviceLocally, type DeviceBridgeDevice } from '../lib/mobile';
import { voidOn } from '../lib/void-events';

/** At most this many targets are in the document. */
const SHOWN = 5;
type Kind = Target['kind'];
/** Containers on this computer reach a phone that is lent to them, and nothing else, at `local_listen`. */
export const lendsLocally = (d: DeviceBridgeDevice, localListen: string | null | undefined): boolean =>
  !!localListen && !isSerial(d) && hostHas('lend_device_locally');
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

const UNITS = [{ value: '1', label: 'minutes' }, { value: '60', label: 'hours' }, { value: '1440', label: 'days' }];
/** How long: the choice, and the length for a custom one. */
function createDuration(device: () => DeviceBridgeDevice) {
  const options = () => durationsFor(device());
  const preset = readLoanDuration();
  const [choice, setChoice] = createSignal(options().some((o) => o.value === preset) ? preset : 'session');
  const [amount, setAmount] = createSignal<number | null>(7);
  const [unit, setUnit] = createSignal('1440');
  return {
    options, choice, setChoice, amount, setAmount, unit, setUnit,
    loan: () => loanFor(choice(), (amount() ?? 0) * Number(unit())),
  };
}

const DurationPicker: Component<{ label: string; of: ReturnType<typeof createDuration> }> = (props) => (
  <>
    <span class="lend-dialog__label">{props.label}</span>
    <Segments label={props.label} size="md" value={props.of.choice()} options={props.of.options()} onChange={props.of.setChoice} />
    <Show when={props.of.choice() === 'custom'}>
      <div class="lend-dialog__custom" data-lend-custom>
        <void-number-input
          aria-label="Custom" min={1} prop:value={props.of.amount()}
          ref={voidOn('void-number-input', 'void-change', (e) => props.of.setAmount(e.detail.value))}
        />
        <Choice label="Unit" value={props.of.unit()} options={UNITS} onChange={props.of.setUnit} />
      </div>
    </Show>
  </>
);

type List = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; targets: Target[] };

export const LendDialog: Component<{
  device: DeviceBridgeDevice; localListen?: string | null; /** Shared with another fort than the one shown. */ elsewhere?: boolean;
  onClose: () => void;
}> = (props) => {
  const stop = new AbortController();
  onCleanup(() => stop.abort());

  // Without the fort, a phone can still go to the containers on this computer.
  const byFort = () => !!props.device.device_id && !props.elsewhere;
  const [local, setLocal] = createSignal(!byFort());
  const [kind, setKind] = createSignal<Kind>('agent');
  const [text, setText] = createSignal('');
  const [pickedId, setPickedId] = createSignal('');
  const duration = createDuration(() => props.device);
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
  createEffect(() => (local() ? undefined : kind()), (k) => { if (k && !started.has(k)) { started.add(k); load(k); } });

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
  const ready = () => {
    const t = picked();
    return !busy() && !!duration.loan() && (local() || (!!t && !cannotWake(t)));
  };

  async function submit() {
    const to = picked();
    const id = props.device.device_id;
    const loan = duration.loan();
    if (!loan || !ready()) return;
    if (!local() && !id) return void setError(`This ${nounOf(props.device)} is no longer shared with the fort.`);
    setBusy(true);
    setError('');
    try {
      if (local()) await lendDeviceLocally(props.device.local_id, loan);
      else await lend(id!, to!, loan, stop.signal);
      if (!stop.signal.aborted) props.onClose();
    } catch (e) {
      if (stop.signal.aborted) return;
      setError(reason(e));
      setBusy(false);
    }
  }
  const action = () => {
    const to = picked();
    if (local() || !to) return busy() ? 'Lending…' : 'Lend';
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
        label="Lend to" size="md" value={local() ? 'local' : kind()}
        onChange={(k) => {
          // The search field goes away and comes back empty.
          if ((k === 'local') !== local()) setText('');
          setLocal(k === 'local');
          if (k !== 'local') setKind(k as Kind);
          setPickedId('');
          setError('');
        }}
        options={[
          ...(byFort() ? [{ value: 'agent', label: 'An agent' }, { value: 'job', label: 'A running job' }] : []),
          ...(lendsLocally(props.device, props.localListen) ? [{ value: 'local', label: 'Local containers' }] : []),
        ]}
      />
      <Show when={!local()}>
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
      </Show>
      <div class="lend-dialog__group">
        <DurationPicker label="For how long" of={duration} />
        <p class="lend-dialog__quiet">
          <Show when={endOf(duration.loan())}>{(end) => <>Until {endText(end())}. </>}</Show>You can take it back at any time.
          {local() ? '' : kind() === 'job' ? ' It also ends when the job ends.' : ' It also ends when the agent goes to sleep.'}
        </p>
      </div>
      <Show when={error()}><div role="alert" data-lend-error><Banner color="error">{error()}</Banner></div></Show>
    </Frame>
  );
};

export const ExtendDialog: Component<{ device: DeviceBridgeDevice; onClose: () => void }> = (props) => {
  const duration = createDuration(() => props.device);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const lease = () => props.device.lease;
  const now = () => {
    const l = lease();
    if (!l) return `Nobody has this ${nounOf(props.device)} any more.`;
    const end = loanEnd(l);
    return `${holderName(l) || 'Someone'} has it${end ? ` until ${endText(end)}` : ''}.`;
  };

  async function submit() {
    const l = lease();
    const id = props.device.device_id;
    const loan = duration.loan();
    if (!l || !id || !loan || busy()) return;
    setBusy(true);
    setError('');
    try {
      await extendDeviceLoan(id, l.lease_id, loan);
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
        <Button variant="filled" disabled={busy() || !lease() || !duration.loan()} onPress={() => void submit()}>{busy() ? 'Extending…' : 'Extend'}</Button>
      </>}
    >
      <p>{now()}</p>
      <Show when={lease()}>
        {(l) => (
          <div class="lend-dialog__group">
            <DurationPicker label="Add" of={duration} />
            <Show when={extendedEnd(l(), duration.loan())}>
              {(end) => <p class="lend-dialog__quiet">New end: {endText(end())}.</p>}
            </Show>
          </div>
        )}
      </Show>
      <Show when={error()}><div role="alert" data-lend-error><Banner color="error">{error()}</Banner></div></Show>
    </Frame>
  );
};
