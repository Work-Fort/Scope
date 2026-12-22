// SPDX-License-Identifier: Apache-2.0
import { createMemo, createSignal, For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { voidOn } from '../../lib/void-events';
import { HOLDERS, SERVICES, type Bundle, type Entry, type Holder, type Scope, type Service, type ServiceId } from './data';
import {
  aboutHolder, addEntries, bundles, capability, cleanScope, countChanges, covers, diffBundles, diffEntries, direct, effective,
  entries, entryLabel, findHolders, fits, groupsOf, holder, isLimited, limitEntry, matcher, number, plural, save, saved,
  savedBundles, scopeText, setBundles, setEntries, setHere, setSavedBundles, sourceName, versions, when, type DiffGroup, type Reason,
} from './model';
import {
  Button, ChangeBar, Choice, Described, HolderPicker, Identity, KindTabs, Lines, paged, Pager, Search, WhereFields, type KindFilter,
} from './parts';
import { PeopleEditor } from './editors';

// --- Settings > Access ------------------------------------------------------

/** The Settings dialog of the shell with the proposed Access tab. Other tabs are left empty here. */
export const AccessSettings: Component<{ onOpen: (id: ServiceId) => void; onBundles: () => void }> = (props) => (
  <void-dialog class="settings" prop:open={true} hide-close>
    <void-dialog-title>Settings</void-dialog-title>
    <void-dialog-body>
      <void-tabs prop:value="access">
        <void-tabs-list>
          <For each={['General', 'Notifications', 'Theme', 'Access', 'About']}>
            {(t) => <void-tabs-trigger value={t.toLowerCase()}>{t}</void-tabs-trigger>}
          </For>
        </void-tabs-list>
        <void-tabs-content value="access">
          <div class="stack settings-access">
            <p class="quiet">Choose who can do what in each service.</p>
            <section>
              <h3>Services</h3>
              <void-rows>
                <For each={SERVICES}>
                  {(s) => (
                    <void-row>
                      <void-row-text>
                        <span>{s.name}</span>
                        <span data-void-type="caption">
                          {s.about}. Access set for {plural(setHere(s.id).length, 'team, person or agent', 'teams, people and agents')}.
                        </span>
                      </void-row-text>
                      <Button size="sm" label={`Open access for ${s.name}`} onPress={() => props.onOpen(s.id)}>Open</Button>
                    </void-row>
                  )}
                </For>
              </void-rows>
            </section>
            <section>
              <h3>Shared by every service</h3>
              <void-rows>
                <void-row>
                  <void-row-text>
                    <span>Bundles</span>
                    <span data-void-type="caption">
                      Sets of access kept in Hive: {bundles().map((b) => b.name).join(', ')}.
                    </span>
                  </void-row-text>
                  <Button size="sm" label="Open bundles" onPress={props.onBundles}>Open</Button>
                </void-row>
              </void-rows>
            </section>
          </div>
        </void-tabs-content>
      </void-tabs>
    </void-dialog-body>
  </void-dialog>
);

// --- Add access: capabilities or a bundle, and where ------------------------

const Dialog: Component<{ title: string; class?: string; onClose: () => void; children: JSX.Element; actions: JSX.Element }> = (props) => (
  <void-dialog prop:open={true} size="lg" class={props.class} ref={voidOn('void-dialog', 'void-close', (e) => {
    if (e.target === e.currentTarget) props.onClose();
  })}>
    <void-dialog-title>{props.title}</void-dialog-title>
    <void-dialog-body><div class="stack">{props.children}</div></void-dialog-body>
    <void-dialog-actions>{props.actions}</void-dialog-actions>
  </void-dialog>
);

const AddDialog: Component<{ service: Service; who: string; onClose: () => void }> = (props) => {
  const [who, setWho] = createSignal(props.who);
  const [what, setWhat] = createSignal<'capabilities' | 'bundle'>('capabilities');
  const [query, setQuery] = createSignal('');
  const [picked, setPicked] = createSignal<string[]>([]);
  const [bundleId, setBundleId] = createSignal('');
  const [where, setWhere] = createSignal<Scope>({});
  const scope = createMemo(() => cleanScope(where()));
  const cap = (id: string) => capability(props.service, id);
  const groups = createMemo(() => {
    const hit = matcher(query());
    return groupsOf(props.service.capabilities.filter((c) => hit(`${c.label} ${c.description} ${c.group}`)));
  });
  /** Already held everywhere, so there is nothing to add. */
  const held = createMemo(() => new Map(
    (who() ? effective(props.service.id, who()) : []).filter((r) => !isLimited(r.scope)).map((r) => [r.capability, r] as const),
  ));
  const bundle = () => bundles().find((b) => b.id === bundleId());
  const privileged = (b: Bundle) => b.capabilities[props.service.id].some((id) => cap(id).privileged);
  /** The privileged thing that was picked, which turns "Where" off. */
  const lock = () => (what() === 'bundle'
    ? (bundle() && privileged(bundle()!) ? `The ${bundle()!.name} bundle` : undefined)
    : picked().map(cap).find((c) => c.privileged)?.label);
  const missing = (keys: string[]) => props.service.scopeKeys
    .filter((k) => scope()[k.key] && !keys.includes(k.key)).map((k) => k.label.toLowerCase()).join(' or ');
  const chosen = () => picked().filter((id) => fits(cap(id), scope()));
  const given = (b: Bundle) => b.capabilities[props.service.id].filter((id) => fits(cap(id), scope()));
  const ready = () => !!who() && (what() === 'bundle' ? !!bundle() && given(bundle()!).length > 0 : chosen().length > 0);
  const add = () => {
    addEntries(props.service.id, what() === 'bundle'
      ? [{ holder: who(), bundle: bundleId(), scope: scope() }]
      : chosen().map((id): Entry => ({ holder: who(), capability: id, scope: scope() })));
    props.onClose();
  };
  return (
    <Dialog
      title={`Add access to ${props.service.name}`} class="picker" onClose={props.onClose}
      actions={<>
        <Button variant="ghost" onPress={props.onClose}>Cancel</Button>
        <Button variant="filled" disabled={!ready()} onPress={add}>
          {what() === 'bundle' ? 'Add bundle' : chosen().length ? `Add ${plural(chosen().length, 'capability', 'capabilities')}` : 'Add'}
        </Button>
      </>}
    >
      <HolderPicker label="Who" value={who()} onChange={(id) => { setWho(id); setPicked([]); }} />
      <WhereFields
        service={props.service} value={where()} onChange={setWhere}
        off={lock() ? `${lock()} is privileged. It always applies everywhere in ${props.service.name}.` : undefined}
      />
      <void-segmented-control
        aria-label="What to give" prop:value={what()}
        ref={voidOn('void-segmented-control', 'void-change', (e) => setWhat(e.detail.value as 'capabilities' | 'bundle'))}
      >
        <void-segmented-control-item value="capabilities">Capabilities</void-segmented-control-item>
        <void-segmented-control-item value="bundle">Bundle from Hive</void-segmented-control-item>
      </void-segmented-control>
      <Show
        when={what() === 'capabilities'}
        fallback={
          <div class="picker-list">
            <void-radio-group
              aria-label="Bundle" prop:value={bundleId()}
              ref={voidOn('void-radio-group', 'void-change', (e) => setBundleId(e.detail.value))}
            >
              <For each={bundles().filter((b) => b.capabilities[props.service.id].length)} keyed={(b) => b.id}>
                {(b) => {
                  const total = () => b().capabilities[props.service.id].length;
                  const off = () => isLimited(scope()) && (privileged(b()) || !given(b()).length);
                  const note = () => (off()
                    ? privileged(b()) ? 'Privileged, so it can’t be limited. Clear the fields above to give it.'
                      : `Nothing in it can be limited by ${missing([])}.`
                    : given(b()).length < total()
                      ? `Gives ${given(b()).length} of its ${total()} capabilities. The others can’t be limited this way, so they aren’t given.`
                      : `Gives ${plural(total(), 'capability', 'capabilities')} in ${props.service.name}.`);
                  return (
                    <void-radio value={b().id} prop:disabled={!who() || off()}>
                      <Described label={b().name} description={`${b().about} ${note()}`} privileged={privileged(b())} />
                    </void-radio>
                  );
                }}
              </For>
            </void-radio-group>
          </div>
        }
      >
        <Search label={`Search ${props.service.capabilities.length} capabilities`} onInput={setQuery} />
        <div class="picker-list">
          <For each={groups()} keyed={(g) => g.group}>
            {(g) => (
              <section>
                <h3>{g().group}</h3>
                <For each={g().items} keyed={(c) => c.id}>
                  {(item) => {
                    const c = item();
                    const has = () => held().get(c.id);
                    const cannot = () => !fits(c, scope());
                    const note = () => {
                      const r = has();
                      if (r) return `Already given${r.team ? ` through ${r.team.name}` : ''}: ${sourceName(props.service, r)}.`;
                      if (!cannot()) return c.description;
                      return c.privileged ? 'Can’t be limited. Clear the fields above to give it.' : `Can’t be limited by ${missing(c.scopes)}.`;
                    };
                    return (
                      <void-checkbox
                        prop:checked={!!has() || (picked().includes(c.id) && !cannot())}
                        prop:disabled={!who() || !!has() || cannot()}
                        ref={voidOn('void-checkbox', 'void-change', (e) => {
                          const on = e.detail.checked;
                          setPicked((p) => (on ? [...p.filter((x) => x !== c.id), c.id] : p.filter((x) => x !== c.id)));
                        })}
                      >
                        <Described label={c.label} description={note()} privileged={c.privileged} />
                      </void-checkbox>
                    );
                  }}
                </For>
              </section>
            )}
          </For>
          <Show when={!groups().length}><p class="quiet">No capability matches “{query()}”.</p></Show>
        </div>
      </Show>
    </Dialog>
  );
};

const WhereDialog: Component<{ service: Service; entry: Entry; onClose: () => void }> = (props) => {
  const [where, setWhere] = createSignal<Scope>(props.entry.scope);
  const keys = () => (props.entry.capability
    ? capability(props.service, props.entry.capability).scopes
    : props.service.scopeKeys.map((k) => k.key));
  return (
    <Dialog
      title={`Where: ${entryLabel(props.service, props.entry)}`} onClose={props.onClose}
      actions={<>
        <Button variant="ghost" onPress={props.onClose}>Cancel</Button>
        <Button variant="filled" onPress={() => { limitEntry(props.service.id, props.entry, cleanScope(where())); props.onClose(); }}>Change</Button>
      </>}
    >
      <Identity who={holder(props.entry.holder)} />
      <WhereFields service={props.service} value={where()} keys={keys()} onChange={setWhere} />
      <p>Will apply to: <span class="strong">{scopeText(props.service, cleanScope(where()), keys())}</span></p>
    </Dialog>
  );
};

// --- Who can do this? -------------------------------------------------------

const ACTORS = HOLDERS.filter((h) => h.kind !== 'team');
interface Hit { who: Holder; reasons: Reason[] }
interface Origin { id: string; title: string; caption: string; hits: Hit[] }

const Checker: Component<{ service: Service }> = (props) => {
  const first = () => props.service.capabilities.find((c) => c.id === 'pr:merge') ?? props.service.capabilities[0]!;
  const [cap, setCap] = createSignal(first().id);
  const [where, setWhere] = createSignal<Scope>({});
  const [query, setQuery] = createSignal('');
  const [kind, setKind] = createSignal<KindFilter>('all');
  const [origin, setOrigin] = createSignal('all');
  const c = () => capability(props.service, cap());
  /** Only the limits this capability has; the others can't change the answer. */
  const asked = createMemo(() => Object.fromEntries(Object.entries(cleanScope(where())).filter(([k]) => c().scopes.includes(k))));
  const answer = createMemo(() => {
    const [can, partly]: [Hit[], Hit[]] = [[], []];
    for (const who of ACTORS) {
      const reasons = effective(props.service.id, who.id).filter((r) => r.capability === cap());
      const here = reasons.filter((r) => covers(r.scope, asked()));
      if (here.length) can.push({ who, reasons: here });
      else if (reasons.length) partly.push({ who, reasons });
    }
    return { can, partly };
  });
  /** What gives the access: each bundle, each team with an entry, then single people and agents. */
  const origins = createMemo((): Origin[] => {
    const found = new Map<string, Origin & { teams: Set<string> }>();
    for (const hit of answer().can) {
      for (const r of hit.reasons) {
        const id = r.bundle ? `${r.bundle.id}/${r.entry ? 'here' : 'hive'}` : r.team ? r.team.id : 'direct';
        const title = r.bundle ? sourceName(props.service, r) : r.team ? `Through ${r.team.name}` : 'Given to them directly';
        const o = found.get(id) ?? { id, title, caption: `Set in ${props.service.name}`, hits: [], teams: new Set<string>() };
        if (r.team) o.teams.add(r.team.id);
        if (r.bundle) o.caption = o.teams.size ? `Through ${plural(o.teams.size, 'team')}` : 'Given to them directly';
        if (o.hits.at(-1) !== hit) o.hits.push(hit);
        found.set(id, o);
      }
    }
    return [...found.values()].sort((a, z) => z.hits.length - a.hits.length);
  });
  const pagesOfOrigins = paged(origins, 5);
  const current = () => origins().find((o) => o.id === origin());
  const rows = createMemo(() => {
    const from = origin() === 'partly' ? answer().partly : current()?.hits ?? answer().can;
    const ids = new Set(findHolders(query(), ACTORS).map((h) => h.id));
    return from.filter((x) => ids.has(x.who.id) && (kind() === 'all' || x.who.kind === kind()));
  });
  const pages = paged(rows, 8);
  const show = (id: string) => { setOrigin(id); pages.go(1); };
  const reset = () => { show('all'); pagesOfOrigins.go(1); };
  const place = () => (isLimited(asked()) ? `in ${scopeText(props.service, asked(), c().scopes)}` : `everywhere in ${props.service.name}`);
  const title = () => (origin() === 'partly' ? 'Only in some places' : current()?.title ?? 'Everyone who can');
  return (
    <div class="stack">
      <div class="question">
        <void-field label="Capability" helper={c().description}>
          <void-combobox prop:value={cap()} ref={voidOn('void-combobox', 'void-change', (e) => { if (e.detail.value) { setCap(e.detail.value); reset(); } })}>
            <void-combobox-content>
              <For each={groupsOf(props.service.capabilities)}>
                {(g) => (
                  <void-option-group>
                    <void-option-group-label>{g.group}</void-option-group-label>
                    <For each={g.items}>
                      {(o) => <void-option value={o.id} label={o.label}><Described label={o.label} description={o.description} /></void-option>}
                    </For>
                  </void-option-group>
                )}
              </For>
            </void-combobox-content>
          </void-combobox>
        </void-field>
        <WhereFields
          service={props.service} value={where()} keys={c().scopes} onChange={(s) => { setWhere(s); reset(); }}
          off={c().privileged ? `Privileged: it always applies everywhere in ${props.service.name}.` : undefined}
        />
      </div>
      <h2 aria-live="polite">
        {number(answer().can.length)} of {number(ACTORS.length)} people and agents can {c().label.toLowerCase()} {place()}
      </h2>
      <div class="people results">
        <div class="stack">
          <void-tree
            aria-label="What gives the access" prop:value={origin()}
            ref={voidOn('void-tree', 'void-select', (e) => { if (e.detail.value) show(e.detail.value); })}
          >
            <OriginItem id="all" title="Everyone who can" caption="From every source" count={answer().can.length} />
            <For each={pagesOfOrigins.items()} keyed={(o) => o.id}>
              {(o) => <OriginItem id={o().id} title={o().title} caption={o().caption} count={o().hits.length} />}
            </For>
            <Show when={answer().partly.length}>
              <OriginItem id="partly" title="Only in some places" caption="Not counted above" count={answer().partly.length} />
            </Show>
          </void-tree>
          <Pager of={pagesOfOrigins} label="Pages of sources" />
        </div>
        <section class="stack" aria-label={title()}>
          <h3>{title()}</h3>
          <div class="filters">
            <Search label="Search these results" onInput={(q) => { setQuery(q); pages.go(1); }} />
            <void-segmented-control
              size="sm" aria-label="Kind" prop:value={kind()}
              ref={voidOn('void-segmented-control', 'void-change', (e) => { setKind(e.detail.value as KindFilter); pages.go(1); })}
            >
              <void-segmented-control-item value="all">All</void-segmented-control-item>
              <void-segmented-control-item value="person">People</void-segmented-control-item>
              <void-segmented-control-item value="agent">Agents</void-segmented-control-item>
            </void-segmented-control>
          </div>
          <Show when={rows().length} fallback={<p class="quiet">Nobody here matches.</p>}>
            <void-rows>
              <For each={pages.items()}>
                {(r) => (
                  <void-row class="reason">
                    <void-row-text><Identity who={r.who} /></void-row-text>
                    <span class="layers">
                      <For each={r.reasons.slice(0, 2)}>
                        {(x) => (
                          <span class="two-line">
                            <span>{sourceName(props.service, x)}</span>
                            <Show when={x.team || isLimited(x.scope)}>
                              <span data-void-type="caption">
                                {[x.team && `through ${x.team.name}`, isLimited(x.scope) && `only ${scopeText(props.service, x.scope, c().scopes)}`].filter(Boolean).join(', ')}
                              </span>
                            </Show>
                          </span>
                        )}
                      </For>
                      <Show when={r.reasons.length > 2}><span data-void-type="caption">and {r.reasons.length - 2} more</span></Show>
                    </span>
                  </void-row>
                )}
              </For>
            </void-rows>
          </Show>
          <Pager of={pages} label="Pages of people and agents" />
        </section>
      </div>
      <Show when={countChanges(diffEntries(props.service, saved(props.service.id), entries(props.service.id)))}>
        <p class="quiet">This answer includes your unsaved changes.</p>
      </Show>
    </div>
  );
};
const OriginItem: Component<{ id: string; title: string; caption: string; count: number }> = (props) => (
  <void-tree-item value={props.id}>
    <void-tree-item-label>
      <span class="two-line"><span>{props.title}</span><span data-void-type="caption">{props.caption}</span></span>
    </void-tree-item-label>
    <void-tree-item-meta>{number(props.count)}</void-tree-item-meta>
  </void-tree-item>
);

// --- History ----------------------------------------------------------------

const History: Component<{ service: Service; onRestore: (number: number) => void }> = (props) => {
  const [query, setQuery] = createSignal('');
  const [picked, setPicked] = createSignal(0);
  const newest = () => versions(props.service.id).at(-1)!.number;
  const list = createMemo(() => {
    const hit = matcher(query());
    return versions(props.service.id).filter((v) => hit(`${v.note} ${v.by} version ${v.number}`)).reverse();
  });
  const pages = paged(list, 8);
  const current = () => versions(props.service.id).find((v) => v.number === (picked() || newest()))!;
  const before = () => versions(props.service.id).find((v) => v.number === current().number - 1)?.entries ?? [];
  return (
    <div class="history">
      <div class="stack">
        <Search label={`Search ${versions(props.service.id).length} versions`} onInput={(q) => { setQuery(q); pages.go(1); }} />
        <Show when={list().length} fallback={<p class="quiet">No version matches.</p>}>
          <void-list class="versions" dividers aria-label="Versions">
            <For each={pages.items()} keyed={(v) => v.number}>
              {(v) => (
                <void-list-item
                  interactive
                  prop:selected={v().number === current().number}
                  ref={voidOn('void-list-item', 'void-click', () => setPicked(v().number))}
                >
                  <span class="two-line">
                    <span>{v().note}</span>
                    <span data-void-type="caption">Version {v().number}, {v().by}, {when(v().at)}</span>
                  </span>
                </void-list-item>
              )}
            </For>
          </void-list>
        </Show>
        <Pager of={pages} label="Pages of versions" />
      </div>
      <section class="stack">
        <div class="between">
          <h2>Version {current().number}</h2>
          <Show when={current().number !== newest()} fallback={<void-badge color="success">In use</void-badge>}>
            <Button onPress={() => props.onRestore(current().number)}>Roll back to this version</Button>
          </Show>
        </div>
        <Lines
          title={current().number === 1 ? 'Set in the first version' : `Changed since version ${current().number - 1}`}
          groups={diffEntries(props.service, before(), current().entries)}
          empty="This version changed nothing."
        />
      </section>
    </div>
  );
};

// --- Review before saving ---------------------------------------------------

const ReviewDialog: Component<{
  name: string; note: string; groups: DiffGroup[]; onClose: () => void; onSave: (note: string) => void;
}> = (props) => {
  const [note, setNote] = createSignal(props.note);
  return (
    <void-dialog prop:open={true} size="lg" ref={voidOn('void-dialog', 'void-close', (e) => {
      if (e.target === e.currentTarget) props.onClose();
    })}>
      <void-dialog-title>Review changes to {props.name}</void-dialog-title>
      <void-dialog-body>
        <div class="stack">
          <Lines title={plural(countChanges(props.groups), 'change')} groups={props.groups} empty="Nothing would change." />
          <void-field label="Note" helper="Shown in the history. Optional.">
            <void-input prop:value={note()} ref={voidOn('void-input', 'void-input', (e) => setNote(e.detail.value))} />
          </void-field>
        </div>
      </void-dialog-body>
      <void-dialog-actions>
        <Button variant="ghost" onPress={props.onClose}>Keep editing</Button>
        <Button variant="filled" disabled={!props.groups.length} onPress={() => props.onSave(note())}>Save changes</Button>
      </void-dialog-actions>
    </void-dialog>
  );
};

// --- The editor page --------------------------------------------------------

const Trail: Component<{ page: string; onBack: () => void }> = (props) => (
  <void-breadcrumbs>
    <void-breadcrumbs-list>
      <void-breadcrumbs-item>
        <a href="#access" onClick={(e) => { e.preventDefault(); props.onBack(); }}>Access</a>
      </void-breadcrumbs-item>
      <void-breadcrumbs-item aria-current="page">{props.page}</void-breadcrumbs-item>
    </void-breadcrumbs-list>
  </void-breadcrumbs>
);

export const EditorPage: Component<{
  service: Service; onBack: () => void; onBundle: (id: string) => void;
}> = (props) => {
  const [tab, setTab] = createSignal('access');
  const [adding, setAdding] = createSignal<string | null>(null);
  const [limiting, setLimiting] = createSignal<Entry | null>(null);
  const [review, setReview] = createSignal(false);
  const [restore, setRestore] = createSignal<number | null>(null);
  const id = () => props.service.id;
  const changes = createMemo(() => diffEntries(props.service, saved(id()), entries(id())));
  return (
    <>
      <void-page>
        <void-page-head flush>
          <Trail page={props.service.name} onBack={props.onBack} />
          <h1>Access to {props.service.name}</h1>
        </void-page-head>
        <void-tabs variant="underline" prop:value={tab()} ref={voidOn('void-tabs', 'void-change', (e) => {
          if (e.target === e.currentTarget) setTab(e.detail.value);
        })}>
          <void-tabs-list>
            <void-tabs-trigger value="access">Access</void-tabs-trigger>
            <void-tabs-trigger value="check">Who can do this?</void-tabs-trigger>
            <void-tabs-trigger value="history">History</void-tabs-trigger>
          </void-tabs-list>
          <void-tabs-content value="access">
            <PeopleEditor service={props.service} onAdd={setAdding} onLimit={(x) => setLimiting(x)} onOpenBundle={props.onBundle} />
          </void-tabs-content>
          <void-tabs-content value="check"><Checker service={props.service} /></void-tabs-content>
          <void-tabs-content value="history"><History service={props.service} onRestore={setRestore} /></void-tabs-content>
        </void-tabs>
      </void-page>
      <ChangeBar count={countChanges(changes())} onDiscard={() => setEntries(id(), saved(id()))} onReview={() => setReview(true)} />
      <Show when={adding() !== null}>
        <AddDialog service={props.service} who={adding()!} onClose={() => setAdding(null)} />
      </Show>
      <Show when={limiting()}>
        {(entry) => <WhereDialog service={props.service} entry={entry()} onClose={() => setLimiting(null)} />}
      </Show>
      <Show when={review()}>
        <ReviewDialog
          name={props.service.name} note="" groups={changes()} onClose={() => setReview(false)}
          onSave={(note) => { save(id(), note); setReview(false); }}
        />
      </Show>
      <Show when={restore()}>
        {(n) => (
          <RollbackDialog service={props.service} number={n()} unsaved={countChanges(changes())} onClose={() => setRestore(null)} />
        )}
      </Show>
    </>
  );
};

/** Its own step with its own API call: it doesn't go through unsaved changes. */
const RollbackDialog: Component<{ service: Service; number: number; unsaved: number; onClose: () => void }> = (props) => {
  const [note, setNote] = createSignal(`Roll back to version ${props.number}`);
  const target = () => versions(props.service.id).find((v) => v.number === props.number)!.entries;
  const groups = createMemo(() => diffEntries(props.service, saved(props.service.id), target()));
  return (
    <Dialog
      title={`Roll back ${props.service.name} to version ${props.number}`} onClose={props.onClose}
      actions={<>
        <Button variant="ghost" onPress={props.onClose}>Cancel</Button>
        <Button variant="filled" disabled={!groups().length} onPress={() => { save(props.service.id, note(), target()); props.onClose(); }}>
          Roll back
        </Button>
      </>}
    >
      <p class="quiet">
        This takes effect straight away and is saved as a new version, so it can be undone.
        <Show when={props.unsaved}> Your {plural(props.unsaved, 'unsaved change')} will be lost.</Show>
      </p>
      <Lines
        title={`${plural(countChanges(groups()), 'change')} for ${plural(groups().length, 'team, person or agent', 'teams, people and agents')}`}
        groups={groups()} empty="Nothing would change."
      />
      <void-field label="Note" helper="Shown in the history. Optional.">
        <void-input prop:value={note()} ref={voidOn('void-input', 'void-input', (e) => setNote(e.detail.value))} />
      </void-field>
    </Dialog>
  );
};

// --- Bundles ----------------------------------------------------------------

export const BundlesPage: Component<{ initial: string; onBack: () => void }> = (props) => {
  const [picked, setPicked] = createSignal(props.initial);
  const [review, setReview] = createSignal(false);
  const [who, setWho] = createSignal('');
  const [kind, setKind] = createSignal<KindFilter>('all');
  const [query, setQuery] = createSignal('');
  const bundle = () => bundles().find((b) => b.id === picked())!;
  const change = (patch: (b: Bundle) => Bundle) =>
    setBundles((all) => all.map((b) => (b.id === picked() ? patch(b) : b)));
  const changes = createMemo(() => diffBundles(savedBundles(), bundles()));
  const reach = createMemo(() => new Set(bundle().holders.flatMap((h) => holder(h).members ?? [h])).size);
  const given = createMemo(() => new Set(bundle().holders));
  /** Without a search: who has it. With one: anyone, so they can be added from the same list. */
  const list = createMemo(() => (who().trim() ? findHolders(who()) : HOLDERS.filter((h) => given().has(h.id)))
    .filter((h) => kind() === 'all' || h.kind === kind()));
  const pages = paged(list, 6);
  const give = (id: string, on: boolean) => change((b) => ({
    ...b, holders: on ? [...b.holders, id] : b.holders.filter((x) => x !== id),
  }));
  const hit = createMemo(() => matcher(query()));
  return (
    <>
      <void-page>
        <void-page-head flush>
          <Trail page="Bundles" onBack={props.onBack} />
          <h1>Bundles</h1>
          <p>Access that works the same in every service. Kept in Hive.</p>
        </void-page-head>
        <div class="stack bundles">
          <void-field label="Bundle">
            <Choice
              label="Bundle" value={picked()} onChange={(v) => { setPicked(v); pages.go(1); }}
              options={bundles().map((b) => ({ value: b.id, label: b.name }))}
            />
          </void-field>
          <p class="quiet">
            {bundle().about} A change here reaches {plural(reach(), 'person or agent', 'people and agents')}.
          </p>
          <section class="stack">
            <h2>Given to {number(given().size)}</h2>
            <div class="filters">
              <Search label={`Search ${number(HOLDERS.length)} to give or remove it`} onInput={(q) => { setWho(q); pages.go(1); }} />
              <KindTabs value={kind()} onChange={(k) => { setKind(k); pages.go(1); }} />
            </div>
            <Show when={list().length} fallback={<p class="quiet">{who().trim() ? 'No name matches.' : 'Nobody of this kind has it.'}</p>}>
              <void-rows>
                <For each={pages.items()}>
                  {(h) => (
                    <void-row>
                      <void-row-text><Identity who={h} caption={`${aboutHolder(h)}${who().trim() && given().has(h.id) ? ', has it' : ''}`} /></void-row-text>
                      <Show
                        when={given().has(h.id)}
                        fallback={<Button size="sm" label={`Give to ${h.name}`} onPress={() => give(h.id, true)}>Give</Button>}
                      >
                        <Button variant="ghost" size="sm" label={`Remove from ${h.name}`} onPress={() => give(h.id, false)}>Remove</Button>
                      </Show>
                    </void-row>
                  )}
                </For>
              </void-rows>
            </Show>
            <Pager of={pages} label="Pages of teams, people and agents" />
          </section>
          <section class="stack">
            <h2>What it allows</h2>
            <div class="filters"><Search label="Search capabilities in every service" onInput={setQuery} /></div>
            <void-accordion multiple>
              <For each={SERVICES}>
                {(s) => {
                  const found = createMemo(() => s.capabilities.filter((c) => hit()(`${c.label} ${c.description} ${c.group}`)));
                  return (
                    <Show when={found().length}>
                      <void-accordion-item prop:open={!!query().trim() || s.id === 'combine'}>
                        <void-accordion-trigger>
                          <span class="between trigger">
                            <span>{s.name}</span>
                            <span data-void-type="caption">{bundle().capabilities[s.id].length} of {s.capabilities.length} allowed</span>
                          </span>
                        </void-accordion-trigger>
                        <void-accordion-content>
                          <div class="bundle-services">
                            <For each={groupsOf(found())} keyed={(g) => g.group}>
                              {(g) => (
                                <section>
                                  <h3>{g().group}</h3>
                                  <For each={g().items} keyed={(c) => c.id}>
                                    {(c) => (
                                      <void-checkbox
                                        prop:checked={bundle().capabilities[s.id].includes(c().id)}
                                        ref={voidOn('void-checkbox', 'void-change', (e) => {
                                          const [on, cid] = [e.detail.checked, c().id];
                                          change((b) => ({
                                            ...b,
                                            capabilities: {
                                              ...b.capabilities,
                                              [s.id]: on ? [...b.capabilities[s.id], cid] : b.capabilities[s.id].filter((x) => x !== cid),
                                            },
                                          }));
                                        })}
                                      >
                                        <Described label={c().label} description={c().description} privileged={c().privileged} />
                                      </void-checkbox>
                                    )}
                                  </For>
                                </section>
                              )}
                            </For>
                          </div>
                        </void-accordion-content>
                      </void-accordion-item>
                    </Show>
                  );
                }}
              </For>
            </void-accordion>
          </section>
        </div>
      </void-page>
      <ChangeBar count={countChanges(changes())} onDiscard={() => setBundles(savedBundles())} onReview={() => setReview(true)} />
      <Show when={review()}>
        <ReviewDialog
          name="bundles" note="" groups={changes()} onClose={() => setReview(false)}
          onSave={() => { setSavedBundles(bundles()); setReview(false); }}
        />
      </Show>
    </>
  );
};
