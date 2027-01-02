// SPDX-License-Identifier: Apache-2.0
/**
 * Who can use a shared device: the agents and teams that may, and those to add. One dialog for every
 * kind of device but shells, which have the same in a window of the app's own (`src/shells`).
 */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { Banner, Button, Search } from '../access/parts';
import {
  changeGrants, granteeInfo, granteeKey, loadAgentGrantees, loadGrants, loadTeamGrantees, type Grantee, type GranteeInfo,
} from '../lib/device-grants';
import { filterBy, findTargets, isBrowser, isSerial, isShell, isTab, nameOf, nounOf } from '../lib/lending';
import type { DeviceBridgeDevice } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import { addToast } from '../stores/toasts';

/** So many rows are in the document at first, and so many more each time the user scrolls near the last one. */
export const ROWS = 100;
export type Loaded<T> = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; value: T };
type Tab = 'allowed' | 'agent' | 'team';
const TABS: Tab[] = ['allowed', 'agent', 'team'];
const NOUN: Record<Tab, string> = { allowed: 'agents and teams', agent: 'agents', team: 'teams' };
const KIND_LABEL: Record<string, string> = { agent: 'Agent', team: 'Team' };
const number = (n: number) => n.toLocaleString('en');

/** Commands reject with a string, everything else with an Error. */
export const reason = (e: unknown): string => (typeof e === 'string' ? e : e instanceof Error ? e.message : 'Something went wrong.');

/** How long those who are allowed may use the device. */
export function accessTerm(d: Pick<DeviceBridgeDevice, 'kind' | 'session_only'>): string {
  const noun = nounOf(d);
  if (isShell(d)) return 'They can use this shell whenever you share it, until you remove them.';
  if (d.session_only) return `They can use the ${noun} until you stop sharing it.`;
  const when = isSerial(d) ? 'connect and share it' : isBrowser(d) && !isTab(d) ? 'share it' : 'plug it in and share it';
  return `They can use the ${noun} whenever you ${when}, until you remove them.`;
}

export interface AccessTo {
  readonly device: Pick<DeviceBridgeDevice, 'kind' | 'label' | 'session_only'>;
  load: (signal: AbortSignal) => Promise<Grantee[]>;
  /** Resolves to the whole list as it is then. */
  change: (how: 'add' | 'remove', some: Grantee[], shown: Grantee[], bulk: boolean) => Promise<Grantee[]>;
  onLoaded?: (grantees: Grantee[]) => void;
  /** The device is off: adding turns it on, also for nobody new. */
  turnOn?: boolean;
  /** It was turned on for those who were allowed already. */
  onTurnedOn?: () => void;
}

/** The lists, and what is done with the ticked ones, for a dialog or a window around them. */
export function createAccess(props: AccessTo) {
  const stop = new AbortController();
  onCleanup(() => stop.abort());

  const [tab, setTab] = createSignal<Tab>('allowed');
  const [allowed, setAllowed] = createSignal<Loaded<Grantee[]>>({ state: 'loading' });
  const [lists, setLists] = createSignal<Record<'agent' | 'team', Loaded<GranteeInfo[]>>>({ agent: { state: 'loading' }, team: { state: 'loading' } });
  const [queries, setQueries] = createSignal<Record<Tab, string>>({ allowed: '', agent: '', team: '' });
  /** What is ticked in each tab, also when a search hides it. */
  const [ticks, setTicks] = createSignal<Record<Tab, ReadonlySet<string>>>({ allowed: new Set(), agent: new Set(), team: new Set() });
  /** Those of the ticks that "Select all" set: agents added that way aren't notified. */
  const bulk = new Set<string>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [off, setOff] = createSignal(!!props.turnOn);

  function loadAllowed() {
    setAllowed({ state: 'loading' });
    props.load(stop.signal).then(
      (value) => {
        if (stop.signal.aborted) return;
        setAllowed({ state: 'ready', value });
        props.onLoaded?.(value);
        // Nobody to turn it on for yet.
        if (off() && !value.length) setTab('agent');
      },
      (e) => { if (!stop.signal.aborted) setAllowed({ state: 'failed', message: reason(e) }); },
    );
  }
  function loadList(kind: 'agent' | 'team') {
    const put = (list: Loaded<GranteeInfo[]>) => { if (!stop.signal.aborted) setLists((all) => ({ ...all, [kind]: list })); };
    put({ state: 'loading' });
    (kind === 'agent' ? loadAgentGrantees : loadTeamGrantees)(stop.signal).then(
      (value) => put({ state: 'ready', value }),
      (e) => put({ state: 'failed', message: reason(e) }),
    );
  }
  // All at once: those who are allowed are agents and teams alike.
  createEffect(() => undefined, () => { loadAllowed(); loadList('agent'); loadList('team'); });

  const allowedNow = () => { const a = allowed(); return a.state === 'ready' ? a.value : []; };
  const allowedKeys = createMemo(() => new Set(allowedNow().map(granteeKey)));
  const ready = (kind: 'agent' | 'team') => { const l = lists()[kind]; return l.state === 'ready' ? l.value : []; };
  /** All that a tab is about. */
  const entries: Record<Tab, () => GranteeInfo[]> = {
    allowed: createMemo(() => (lists(), allowedNow().map(granteeInfo))), // again when names arrive
    agent: createMemo(() => ready('agent').filter((g) => !allowedKeys().has(granteeKey(g)))),
    team: createMemo(() => ready('team').filter((g) => !allowedKeys().has(granteeKey(g)))),
  };
  const about = (t: Tab, g: GranteeInfo) => (t === 'allowed' ? [KIND_LABEL[g.kind] ?? g.kind, g.about].filter(Boolean).join(', ') : g.about);
  const found: Record<Tab, () => GranteeInfo[]> = {
    // The newest stay on top.
    allowed: createMemo(() => filterBy(entries.allowed(), queries().allowed, (g) => `${g.name}\n${g.id}\n${about('allowed', g)}`)),
    agent: createMemo(() => findTargets(entries.agent(), queries().agent)),
    team: createMemo(() => findTargets(entries.team(), queries().team)),
  };

  const ticked = (t: Tab) => ticks()[t];
  const chosen = (t: Tab) => entries[t]().filter((g) => ticked(t).has(granteeKey(g)));
  function tick(t: Tab, all: GranteeInfo[], on: boolean) {
    setError('');
    if (!on) for (const g of all) bulk.delete(granteeKey(g));
    setTicks((old) => {
      const next = new Set(old[t]);
      for (const g of all) (on ? next.add(granteeKey(g)) : next.delete(granteeKey(g)));
      return { ...old, [t]: next };
    });
  }
  function tickAll() {
    const t = tab();
    const on = !allFound();
    // One that the user ticked already stays their own choice.
    for (const g of found[t]()) if (on && !ticked(t).has(granteeKey(g))) bulk.add(granteeKey(g));
    tick(t, found[t](), on);
  }
  const tickedFound = () => found[tab()]().filter((g) => ticked(tab()).has(granteeKey(g))).length;
  const allFound = () => found[tab()]().length > 0 && tickedFound() === found[tab()]().length;

  async function save() {
    const from = tab();
    const some = chosen(from).map(({ kind, id }) => ({ kind, id }));
    const same = turnsOn();
    if ((!some.length && !same) || busy()) return;
    const { device } = props;
    setBusy(true);
    setError('');
    try {
      const how = from === 'allowed' && !same ? 'remove' : 'add';
      const now = await props.change(how, some, allowedNow(), some.some((g) => bulk.has(granteeKey(g))));
      if (stop.signal.aborted) return;
      setAllowed({ state: 'ready', value: now });
      setTicks((old) => ({ ...old, [from]: new Set<string>() }));
      for (const g of some) bulk.delete(granteeKey(g));
      if (how === 'add') setOff(false);
      props.onLoaded?.(now);
      if (same) props.onTurnedOn?.();
    } catch (e) {
      if (stop.signal.aborted) return void addToast('error', `Could not save who can use ${nameOf(device)}. ${reason(e)}`);
      setError(reason(e));
    } finally {
      if (!stop.signal.aborted) setBusy(false);
    }
  }

  /** Why a tab has no rows, if it has none. */
  function none(t: Tab): string {
    if (allowed().state === 'loading') return `Loading who can use this ${nounOf(props.device)}…`;
    if (t !== 'allowed' && lists()[t].state === 'loading') return `Loading ${NOUN[t]}…`;
    if (found[t]().length) return '';
    if (queries()[t].trim() && entries[t]().length) return `No ${t === 'allowed' ? 'agents or teams' : NOUN[t]} match.`;
    if (t === 'allowed') return `None. Only you can use this ${nounOf(props.device)}.`;
    return ready(t).length ? `No more ${NOUN[t]} to add.` : `There are no ${NOUN[t]}.`;
  }
  const failure = (t: Tab): { text: string; retry: () => void } | undefined => {
    const a = allowed();
    if (a.state === 'failed') return { text: `Could not load who can use this ${nounOf(props.device)}. ${a.message}`, retry: loadAllowed };
    if (t === 'allowed') return undefined;
    const l = lists()[t];
    return l.state === 'failed' ? { text: `Could not load the ${NOUN[t]}. ${l.message}`, retry: () => loadList(t) } : undefined;
  };

  const Pane: Component<{ tab: Tab }> = (p) => {
    const t = p.tab;
    const [limit, setLimit] = createSignal(ROWS);
    let list: HTMLElement | undefined;
    // Another search begins at its top again.
    createEffect(() => queries()[t], () => { setLimit(ROWS); if (list) list.scrollTop = 0; });
    return (
      <div class="who-dialog__pane" data-access-pane={t}>
        <Show when={t === 'allowed'}><p class="who-dialog__term" data-access-term>{accessTerm(props.device)}</p></Show>
        <Search
          label={`Search ${number(entries[t]().length)} ${NOUN[t]}`}
          onInput={(text) => setQueries((all) => ({ ...all, [t]: text }))}
        />
        <Show when={failure(t)}>
          {(f) => (
            <div role="alert" class="who-dialog__failure" data-access-failed>
              <Banner color="error">{f().text}</Banner>
              <div><Button onPress={() => f().retry()}>Try again</Button></div>
            </div>
          )}
        </Show>
        <Show when={!failure(t)}>
          <div class="who-dialog__frame">
            <div
              class="who-dialog__list" role="group" aria-label={t === 'allowed' ? 'Allowed agents and teams' : t === 'agent' ? 'Agents' : 'Teams'}
              ref={(el) => { list = el; }}
              onScroll={(e) => {
                const el = e.currentTarget;
                if (limit() < found[t]().length && el.scrollHeight - el.scrollTop < 2 * el.clientHeight) setLimit((n) => n + ROWS);
              }}
            >
              <For each={found[t]().slice(0, limit())} keyed={granteeKey}>
                {(g) => (
                  <div class="who-dialog__entry">
                    <void-checkbox
                      data-grantee={granteeKey(g())} prop:checked={ticked(t).has(granteeKey(g()))} prop:disabled={busy()}
                      ref={voidOn('void-checkbox', 'void-change', (e) => tick(t, [g()], e.detail.checked))}
                    >
                      <void-row-text>
                        <span class="who-dialog__name">{g().name}</span>
                        <Show when={about(t, g())}><span data-void-type="caption">{about(t, g())}</span></Show>
                      </void-row-text>
                    </void-checkbox>
                  </div>
                )}
              </For>
              <Show when={none(t)}><p class="who-dialog__none" aria-live="polite" data-access-none>{none(t)}</p></Show>
            </div>
          </div>
        </Show>
      </div>
    );
  };

  const count = () => chosen(tab()).length;
  /** With nobody ticked, the button is for everybody who is allowed. */
  const turnsOn = () => off() && tab() === 'allowed' && !count() && allowedNow().length > 0;
  const action = () => (turnsOn() ? `Turn on for ${number(allowedNow().length)}` : `${tab() === 'allowed' ? 'Remove' : 'Add'}${count() ? ` ${number(count())}` : ''}`);

  const Lists: Component = () => (
    <>
      <void-tabs
        class="who-dialog__tabs" prop:value={tab()}
        ref={voidOn('void-tabs', 'void-change', (e) => {
          // The ticks fire void-change too, and it bubbles.
          if (e.target !== e.currentTarget) return;
          setError('');
          setTab(e.detail.value as Tab);
        })}
      >
        <void-tabs-list>
          <void-tabs-trigger value="allowed">
            Allowed <Show when={allowed().state === 'ready'}><span class="tab-count" data-access-count>{number(allowedNow().length)}</span></Show>
          </void-tabs-trigger>
          <void-tabs-trigger value="agent">Add agents</void-tabs-trigger>
          <void-tabs-trigger value="team">Add teams</void-tabs-trigger>
        </void-tabs-list>
        <For each={TABS}>{(t) => <void-tabs-content value={t}><Pane tab={t} /></void-tabs-content>}</For>
      </void-tabs>
      <Show when={error()}><div role="alert" data-access-error><Banner color="error">Could not save. {error()}</Banner></div></Show>
    </>
  );
  const Actions: Component = () => (
    <>
      <void-checkbox
        data-access-all prop:checked={allFound()} prop:indeterminate={tickedFound() > 0 && !allFound()}
        prop:disabled={busy() || !found[tab()]().length}
        ref={voidOn('void-checkbox', 'void-change', tickAll)}
      >
        Select all {number(found[tab()]().length)}
      </void-checkbox>
      {/* The dark scheme's caution is yellow with dark text. That of the light one is brown, and isn't wanted here (#scope#6294). */}
      <void-button
        data-theme={count() && tab() === 'allowed' ? 'dark' : undefined} data-access-save
        variant={count() || turnsOn() ? 'filled' : 'outline'} color={count() && tab() === 'allowed' ? 'caution' : 'default'}
        prop:disabled={!(count() || turnsOn()) || busy()}
        ref={voidOn('void-button', 'void-click', () => void save())}
      >
        {action()}
      </void-button>
    </>
  );

  return { Lists, Actions };
}

export const DeviceAccessDialog: Component<{
  device: DeviceBridgeDevice; onLoaded: (grantees: Grantee[]) => void; onClose: () => void;
}> = (props) => {
  const { Lists, Actions } = createAccess({
    get device() { return props.device; },
    load: (signal) => loadGrants(props.device, signal),
    change: (how, some, shown, bulk) => changeGrants(props.device, how, some, shown, { bulk }),
    onLoaded: (grantees) => props.onLoaded(grantees),
  });
  return (
    // In a portal, so that its events don't reach the Settings dialog.
    <Portal>
      <void-dialog
        prop:open={true} size="lg" class="who-dialog"
        ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) props.onClose(); })}
      >
        <void-dialog-title>Who can use {nameOf(props.device)}</void-dialog-title>
        <void-dialog-body class="who-dialog__body">
          <Lists />
          <void-divider />
        </void-dialog-body>
        <void-dialog-actions class="who-dialog__actions">
          <Actions />
        </void-dialog-actions>
      </void-dialog>
    </Portal>
  );
};
