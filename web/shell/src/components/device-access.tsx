// SPDX-License-Identifier: Apache-2.0
/** Which agents and teams may use a phone on their own: a line under the phone in Settings, and the dialog to change it. */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Component } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { Banner, Button, Search, Segments } from '../access/parts';
import {
  granteeInfo, granteeKey, grantsCaption, knowsGrantee, learnNames, loadAgentGrantees, loadGrants, loadTeamGrantees, MAX_GRANTS, saveGrants,
  type Grantee, type GranteeInfo,
} from '../lib/device-grants';
import { findTargets, nounOf } from '../lib/lending';
import type { DeviceBridgeDevice } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import { addToast } from '../stores/toasts';

/** At most this many search results are in the document. */
export const SHOWN = 5;
export type Loaded<T> = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; value: T };
type Kind = 'agent' | 'team';
const NOUN: Record<Kind, [one: string, many: string]> = { agent: ['agent', 'agents'], team: ['team', 'teams'] };
const KIND_LABEL: Record<string, string> = { agent: 'Agent', team: 'Team' };

/** Commands reject with a string, everything else with an Error. */
export const reason = (e: unknown): string => (typeof e === 'string' ? e : e instanceof Error ? e.message : 'Something went wrong.');

export const Frame: Component<{ title: string; size?: 'lg'; onClose: () => void; children: JSX.Element; actions: JSX.Element }> = (props) => (
  // In a portal, so that its events don't reach the Settings dialog.
  <Portal>
    <void-dialog
      prop:open={true} size={props.size} class="device-dialog"
      ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) props.onClose(); })}
    >
      <void-dialog-title>{props.title}</void-dialog-title>
      <void-dialog-body><div class="device-dialog__stack">{props.children}</div></void-dialog-body>
      <void-dialog-actions>{props.actions}</void-dialog-actions>
    </void-dialog>
  </Portal>
);

/** How many of `n` matches a list shows, with what to do to see the others. */
export function countCaption(n: number, searching: boolean, [one, many]: [one: string, many: string]): string {
  if (!n) return searching ? `No ${many} match.` : `There are no ${many}.`;
  if (n > SHOWN) return `Showing ${SHOWN} of ${n.toLocaleString()} ${many}. ${searching ? 'Keep typing' : 'Search'} to find the others.`;
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** Named entries, each with one button. */
export const ActionList: Component<{
  label: string; items: GranteeInfo[]; caption: (item: GranteeInfo) => string; action: (item: GranteeInfo) => string;
  disabled: (item: GranteeInfo) => boolean; onAction: (item: GranteeInfo) => void;
}> = (props) => (
  <void-list aria-label={props.label}>
    <For each={props.items} keyed={granteeKey}>
      {(item) => (
        <void-list-item class="device-access__item" data-grantee={granteeKey(item())}>
          <void-row-text>
            <span>{item().name}</span>
            <span data-void-type="caption">{props.caption(item())}</span>
          </void-row-text>
          <Button
            label={`${props.action(item())} ${item().name}`} disabled={props.disabled(item())}
            onPress={() => props.onAction(item())}
          >
            {props.action(item())}
          </Button>
        </void-list-item>
      )}
    </For>
  </void-list>
);

export const DeviceAccessDialog: Component<{
  device: DeviceBridgeDevice; onLoaded: (grantees: Grantee[]) => void; onClose: () => void;
}> = (props) => {
  const stop = new AbortController();
  onCleanup(() => stop.abort());
  let heading: HTMLElement | undefined;

  const [saved, setSaved] = createSignal<Loaded<Grantee[]>>({ state: 'loading' });
  const [draft, setDraft] = createSignal<Grantee[]>([]);
  const [lists, setLists] = createSignal<Partial<Record<Kind, Loaded<GranteeInfo[]>>>>({});
  const [kind, setKind] = createSignal<Kind>('agent');
  const [text, setText] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');

  function loadSaved() {
    setSaved({ state: 'loading' });
    loadGrants(props.device, stop.signal).then(
      (value) => {
        if (stop.signal.aborted) return;
        setDraft(value);
        setSaved({ state: 'ready', value });
        props.onLoaded(value);
      },
      (e) => { if (!stop.signal.aborted) setSaved({ state: 'failed', message: reason(e) }); },
    );
  }
  function loadList(k: Kind) {
    const put = (list: Loaded<GranteeInfo[]>) => { if (!stop.signal.aborted) setLists((all) => ({ ...all, [k]: list })); };
    put({ state: 'loading' });
    (k === 'agent' ? loadAgentGrantees : loadTeamGrantees)(stop.signal).then(
      (value) => put({ state: 'ready', value }),
      (e) => put({ state: 'failed', message: reason(e) }),
    );
  }
  // Both at once: the list names agents and teams alike.
  createEffect(() => undefined, () => { loadSaved(); loadList('agent'); loadList('team'); });

  const before = () => { const s = saved(); return s.state === 'ready' ? s.value : []; };
  const failure = () => { const s = saved(); return s.state === 'failed' ? s.message : ''; };
  const list = (): Loaded<GranteeInfo[]> => lists()[kind()] ?? { state: 'loading' };
  const all = () => { const l = list(); return l.state === 'ready' ? l.value : []; };
  const listFailure = () => { const l = list(); return l.state === 'failed' ? l.message : ''; };
  const found = createMemo(() => findTargets(all(), text()));
  const chosen = createMemo(() => new Set(draft().map(granteeKey)));
  // Again when names arrive.
  const allowed = createMemo(() => (lists(), draft().map(granteeInfo)));

  const added = () => { const had = new Set(before().map(granteeKey)); return draft().filter((g) => !had.has(granteeKey(g))).length; };
  const removed = () => before().filter((g) => !chosen().has(granteeKey(g))).length;
  const changed = () => added() + removed() > 0;
  const clears = () => changed() && !draft().length;
  const full = () => draft().length >= MAX_GRANTS;

  const isChosen = (g: Grantee) => chosen().has(granteeKey(g));
  function toggle(g: Grantee) {
    setError('');
    const key = granteeKey(g);
    setDraft((d) => (d.some((x) => granteeKey(x) === key) ? d.filter((x) => granteeKey(x) !== key) : [...d, { kind: g.kind, id: g.id }]));
  }
  /** From the list of those allowed: the pressed button goes away, so the focus moves to the list's name. */
  function drop(change: () => void) {
    change();
    heading?.focus();
  }

  const about = (g: GranteeInfo) => [KIND_LABEL[g.kind] ?? g.kind, g.about].filter(Boolean).join(', ');
  const count = () => {
    if (list().state !== 'ready') return `Loading ${NOUN[kind()][1]}…`;
    return countCaption(found().length, !!text().trim(), NOUN[kind()]);
  };
  const summary = () => {
    if (clears()) return `Saving removes all access: only you will be able to use this ${nounOf(props.device)}.`;
    if (!changed()) return full() ? `This list is full: it can have ${MAX_GRANTS} agents and teams.` : 'No changes yet.';
    const parts = [added() ? `${added()} to add` : '', removed() ? `${removed()} to remove` : ''].filter(Boolean).join(', ');
    return `${parts}. Nothing changes until you save.${full() ? ` The list is full (${MAX_GRANTS}).` : ''}`;
  };

  async function submit() {
    if (!changed() || busy()) return;
    const { label } = props.device;
    setBusy(true);
    setError('');
    try {
      const now = await saveGrants(props.device, draft());
      addToast('success', now.length ? `Saved who can use ${label}.` : `Removed all access to ${label}.`);
      if (stop.signal.aborted) return;
      props.onLoaded(now);
      props.onClose();
    } catch (e) {
      if (stop.signal.aborted) return void addToast('error', `Could not save who can use ${label}. ${reason(e)}`);
      setError(reason(e));
      setBusy(false);
    }
  }

  return (
    <Frame
      title={`Who can use ${props.device.label}`} size="lg" onClose={() => props.onClose()}
      actions={<>
        <Button onPress={() => props.onClose()}>Cancel</Button>
        <Button variant="filled" disabled={!changed() || busy()} onPress={() => void submit()}>
          {busy() ? 'Saving…' : clears() ? 'Remove all access' : 'Save'}
        </Button>
      </>}
    >
      <p class="device-dialog__quiet">
        {`These agents and teams can use the ${nounOf(props.device)} whenever you plug it in and share it, until you remove them.`}
      </p>
      <Show when={failure()}>
        <div role="alert" data-access-failed><Banner color="error">Could not load who can use this {nounOf(props.device)}. {failure()}</Banner></div>
        <div><Button onPress={loadSaved}>Try again</Button></div>
      </Show>
      <Show when={saved().state === 'loading'}><p class="device-dialog__quiet" aria-live="polite">Loading who can use this {nounOf(props.device)}…</p></Show>
      <Show when={saved().state === 'ready'}>
        <div class="device-dialog__group">
          <div class="device-access__heading">
            <span class="device-dialog__label" tabindex="-1" ref={(el: HTMLElement) => { heading = el; }}>
              Allowed agents & teams{draft().length ? ` (${draft().length})` : ''}
            </span>
            <Show when={draft().length > 1}>
              <Button disabled={busy()} onPress={() => drop(() => { setError(''); setDraft([]); })}>Remove all</Button>
            </Show>
          </div>
          <Show when={draft().length} fallback={<p class="device-dialog__quiet">None. Add them below.</p>}>
            <div class="device-access__allowed" data-access-allowed>
              <ActionList
                label="Allowed agents and teams" items={allowed()} caption={about} action={() => 'Remove'} disabled={() => busy()}
                onAction={(g) => drop(() => toggle(g))}
              />
            </div>
          </Show>
          <p class="device-dialog__quiet" aria-live="polite" data-access-summary>{summary()}</p>
        </div>
        <div class="device-dialog__group">
          <span class="device-dialog__label">Add</span>
          <Segments
            label="Add" size="md" value={kind()} onChange={(k) => setKind(k as Kind)}
            options={[{ value: 'agent', label: 'Agents' }, { value: 'team', label: 'Teams' }]}
          />
          <Search
            label={all().length ? `Search ${all().length.toLocaleString()} ${NOUN[kind()][1]}` : `Search ${NOUN[kind()][1]}`}
            onInput={setText}
          />
          <div class="device-access__results" data-access-results>
            <Show
              when={!listFailure()}
              fallback={<>
                <Banner color="error">Could not load the {NOUN[kind()][1]}. {listFailure()}</Banner>
                <div><Button onPress={() => loadList(kind())}>Try again</Button></div>
              </>}
            >
              <ActionList
                label={kind() === 'agent' ? 'Agents' : 'Teams'} items={found().slice(0, SHOWN)} caption={(g) => g.about || g.id}
                action={(g) => (isChosen(g) ? 'Remove' : 'Add')} disabled={(g) => busy() || (full() && !isChosen(g))} onAction={toggle}
              />
              <p class="device-dialog__quiet" aria-live="polite" data-access-count>{count()}</p>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={error()}><div role="alert" data-access-error><Banner color="error">Could not save. {error()}</Banner></div></Show>
    </Frame>
  );
};

/** `active`: Settings is showing. The list is read again each time it opens. */
export const DeviceAccessRow: Component<{ device: DeviceBridgeDevice; active: boolean; signedIn: boolean }> = (props) => {
  const [grants, setGrants] = createSignal<Loaded<Grantee[]>>({ state: 'loading' });
  const [editing, setEditing] = createSignal(false);
  /** Counts up when names arrive, so that the caption uses them. */
  const [named, setNamed] = createSignal(0);
  let latest = 0;
  onCleanup(() => { latest = -1; });

  function show(value: Grantee[]) {
    if (latest < 0) return;
    // A slower read must not bring back an older list.
    latest += 1;
    setGrants({ state: 'ready', value });
    if (value.some((g) => !knowsGrantee(g))) void learnNames().then(() => { if (latest >= 0) setNamed((n) => n + 1); });
  }
  createEffect(
    () => props.active && props.signedIn && `${props.device.kind}/${props.device.serial}`,
    (wanted) => {
      if (!wanted) return;
      const mine = ++latest;
      loadGrants(props.device).then(
        (value) => { if (mine === latest) show(value); },
        (e) => { if (mine === latest) setGrants({ state: 'failed', message: reason(e) }); },
      );
    },
  );

  const caption = () => {
    named();
    if (!props.signedIn) return 'Sign in to the Fort to see and change them.';
    const g = grants();
    if (g.state === 'loading') return 'Loading…';
    return g.state === 'failed' ? `Could not load them. ${g.message}` : grantsCaption(g.value, props.device);
  };

  return (
    <>
      <void-row class="device-bridge__phone device-access__row" data-device-access={props.device.local_id}>
        <void-row-text>
          <span>Allowed agents & teams</span>
          <span data-void-type="caption" data-device-access-caption>{caption()}</span>
        </void-row-text>
        <void-actions>
          <Button
            disabled={!props.signedIn}
            label={`Edit access to ${props.device.label}`}
            onPress={() => setEditing(true)}
          >
            Edit access…
          </Button>
        </void-actions>
      </void-row>
      <Show when={editing()}>
        <DeviceAccessDialog device={props.device} onLoaded={show} onClose={() => setEditing(false)} />
      </Show>
    </>
  );
};
