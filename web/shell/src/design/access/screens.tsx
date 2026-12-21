// SPDX-License-Identifier: Apache-2.0
import { createMemo, createSignal, For, Show, type Component } from 'solid-js';
import { voidOn } from '../../lib/void-events';
import { HOLDERS, SERVICES, type Bundle, type Entry, type Service, type ServiceId } from './data';
import {
  addEntries, bundles, capability, countChanges, diffBundles, diffEntries, effective, entries, groupsOf,
  holder, KINDS, plural, save, saved, savedBundles, setBundles, setEntries, setSavedBundles, versions, when,
  type DiffGroup, type Reason,
} from './model';
import { Button, ChangeBar, Choice, Described, Identity, Lines, Source } from './parts';
import { MatrixEditor, PeopleEditor, TableEditor } from './editors';

export type Option = 'a' | 'b' | 'c';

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
                          {s.about}. {plural(entries(s.id).length, 'entry', 'entries')} set in {s.name}.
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

// --- Add access: the capability picker --------------------------------------

const AddDialog: Component<{ service: Service; who: string; onClose: () => void }> = (props) => {
  const [who, setWho] = createSignal(props.who);
  const [query, setQuery] = createSignal('');
  const [picked, setPicked] = createSignal<string[]>([]);
  const [place, setPlace] = createSignal('');
  const groups = createMemo(() => groupsOf(props.service.capabilities.filter((c) =>
    `${c.label} ${c.description}`.toLowerCase().includes(query().toLowerCase()))));
  /** Already held everywhere, so there is nothing to add. */
  const held = (id: string) =>
    who() ? effective(props.service.id, who()).find((r) => r.capability === id && !r.place) : undefined;
  const wholeOnly = () => picked().map((id) => capability(props.service, id)).filter((c) => !c.placeable);
  const add = () => {
    addEntries(props.service.id, picked().map((id): Entry => ({
      holder: who(), capability: id, place: capability(props.service, id).placeable ? place() : '',
    })));
    props.onClose();
  };
  return (
    <void-dialog prop:open={true} size="lg" class="picker" ref={voidOn('void-dialog', 'void-close', (e) => {
      if (e.target === e.currentTarget) props.onClose();
    })}>
      <void-dialog-title>Add access to {props.service.name}</void-dialog-title>
      <void-dialog-body>
        <div class="stack">
          <div class="pair">
            <void-field label="Who">
              <void-combobox
                placeholder="Team, person or agent" prop:value={who()}
                ref={voidOn('void-combobox', 'void-change', (e) => { setWho(e.detail.value); setPicked([]); })}
              >
                <void-combobox-content>
                  <For each={KINDS}>
                    {(k) => (
                      <void-option-group>
                        <void-option-group-label>{k.label}</void-option-group-label>
                        <For each={HOLDERS.filter((h) => h.kind === k.kind)}>
                          {(h) => <void-option value={h.id}>{h.name}</void-option>}
                        </For>
                      </void-option-group>
                    )}
                  </For>
                </void-combobox-content>
              </void-combobox>
            </void-field>
            <void-field label="Where">
              <Choice
                label="Where" value={place()} onChange={setPlace}
                options={[
                  { value: '', label: `Everywhere in ${props.service.name}` },
                  ...props.service.places.map((p) => ({ value: p, label: p })),
                ]}
              />
            </void-field>
          </div>
          <void-input
            type="search" placeholder="Search capabilities" aria-label="Search capabilities"
            ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))}
          />
          <div class="picker-list">
            <For each={groups()} keyed={(g) => g.group}>
              {(g) => (
                <section>
                  <h3>{g().group}</h3>
                  <For each={g().items}>
                    {(c) => (
                      <void-checkbox
                        prop:checked={!!held(c.id) || picked().includes(c.id)}
                        prop:disabled={!who() || !!held(c.id)}
                        ref={voidOn('void-checkbox', 'void-change', (e) => {
                          const on = e.detail.checked;
                          setPicked((p) => (on ? [...p, c.id] : p.filter((x) => x !== c.id)));
                        })}
                      >
                        <Described
                          label={c.label}
                          description={held(c.id) ? `${c.description} ${alreadyText(held(c.id)!, props.service)}` : c.description}
                        />
                      </void-checkbox>
                    )}
                  </For>
                </section>
              )}
            </For>
            <Show when={!groups().length}><p class="quiet">No capability matches “{query()}”.</p></Show>
          </div>
          <Show when={place() && wholeOnly().length}>
            <p class="quiet">
              {wholeOnly().map((c) => c.label).join(', ')} can’t be limited to one {props.service.placeWord}, so it
              applies everywhere.
            </p>
          </Show>
        </div>
      </void-dialog-body>
      <void-dialog-actions>
        <Button variant="ghost" onPress={props.onClose}>Cancel</Button>
        <Button variant="filled" disabled={!who() || !picked().length} onPress={add}>
          {picked().length ? `Add ${plural(picked().length, 'capability', 'capabilities')}` : 'Add'}
        </Button>
      </void-dialog-actions>
    </void-dialog>
  );
};
const alreadyText = (r: Reason, s: Service) => {
  const from = r.bundle ? `the ${r.bundle.name} bundle` : s.name;
  return r.team ? `Already given to ${r.team.name} by ${from}.` : `Already given by ${from}.`;
};

// --- Who can do this? -------------------------------------------------------

const Checker: Component<{ service: Service }> = (props) => {
  const [cap, setCap] = createSignal(props.service.capabilities.find((c) => c.placeable)!.id);
  const [place, setPlace] = createSignal('');
  const [who, setWho] = createSignal('');
  const c = () => capability(props.service, cap());
  const results = createMemo(() => HOLDERS.filter((h) => h.kind !== 'team' && (!who() || h.id === who()))
    .map((h) => ({
      who: h,
      reasons: effective(props.service.id, h.id).filter((r) =>
        r.capability === cap() && (!r.place || !c().placeable || r.place === place())),
    })));
  const yes = () => results().filter((r) => r.reasons.length);
  const target = () => `${c().label.toLowerCase()}${c().placeable ? ` ${place() ? `in ${place()}` : 'everywhere'}` : ''}`;
  return (
    <div class="stack">
      <div class="question">
        <void-field label="Capability" helper={c().description}>
          <void-combobox prop:value={cap()} ref={voidOn('void-combobox', 'void-change', (e) => { if (e.detail.value) setCap(e.detail.value); })}>
            <void-combobox-content>
              <For each={groupsOf(props.service.capabilities)}>
                {(g) => (
                  <void-option-group>
                    <void-option-group-label>{g.group}</void-option-group-label>
                    <For each={g.items}>
                      {(o) => (
                        <void-option value={o.id} label={o.label}>
                          <Described label={o.label} description={o.description} />
                        </void-option>
                      )}
                    </For>
                  </void-option-group>
                )}
              </For>
            </void-combobox-content>
          </void-combobox>
        </void-field>
        <Show when={c().placeable}>
          <void-field label="Where">
            <Choice label="Where" value={place()} onChange={setPlace} options={[
              { value: '', label: 'Everywhere' }, ...props.service.places.map((p) => ({ value: p, label: p })),
            ]} />
          </void-field>
        </Show>
        <void-field label="Who">
          <Choice label="Who" value={who()} onChange={setWho} options={[
            { value: '', label: 'Anyone' },
            ...HOLDERS.filter((h) => h.kind !== 'team').map((h) => ({ value: h.id, label: h.name })),
          ]} />
        </void-field>
      </div>
      <h2 aria-live="polite">
        <Show when={who()} fallback={`${yes().length} of ${results().length} people and agents can ${target()}`}>
          {holder(who()).name} {yes().length ? 'can' : 'can’t'} {target()}
        </Show>
      </h2>
      <Show when={yes().length} fallback={<p class="quiet">No bundle, team or {props.service.name} entry gives this.</p>}>
        <void-table stack="36rem" aria-label="Who can do this">
          <table>
            <thead><tr><th data-stack="title">Who</th><th>Given by</th></tr></thead>
            <tbody>
              <For each={yes()}>
                {(r) => (
                  <tr>
                    <td><Identity who={r.who} /></td>
                    <td>
                      <span class="layers">
                        <For each={r.reasons}>
                          {(x) => (
                            <span class="source">
                              <Source service={props.service} reason={x} />
                              <Show when={x.place}><span data-void-type="caption">only {x.place}</span></Show>
                            </span>
                          )}
                        </For>
                      </span>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </void-table>
      </Show>
      <Show when={countChanges(diffEntries(props.service, saved(props.service.id), entries(props.service.id)))}>
        <p class="quiet">This answer includes your unsaved changes.</p>
      </Show>
    </div>
  );
};

// --- History ----------------------------------------------------------------

const History: Component<{ service: Service; onRestore: (number: number) => void }> = (props) => {
  const list = () => [...versions(props.service.id)].reverse();
  const [picked, setPicked] = createSignal(0);
  const current = () => list().find((v) => v.number === picked()) ?? list()[0]!;
  const before = () => versions(props.service.id).find((v) => v.number === current().number - 1)?.entries ?? [];
  const isLive = () => current().number === list()[0]!.number;
  return (
    <div class="history">
      <void-list class="versions" dividers aria-label="Versions">
        <For each={list()} keyed={(v) => v.number}>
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
      <section class="stack">
        <div class="between">
          <h2>Version {current().number}</h2>
          <Show when={!isLive()} fallback={<void-badge color="success">In use</void-badge>}>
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
  service: Service; option: Option; onBack: () => void; onBundle: (id: string) => void;
}> = (props) => {
  const [tab, setTab] = createSignal('access');
  const [adding, setAdding] = createSignal<string | null>(null);
  const [review, setReview] = createSignal<string | null>(null);
  const id = () => props.service.id;
  const changes = createMemo(() => diffEntries(props.service, saved(id()), entries(id())));
  const editor = { onAdd: (who?: string) => setAdding(who ?? ''), onOpenBundle: (b: string) => props.onBundle(b) };
  return (
    <>
      <void-page width={props.option === 'b' ? 'wide' : 'default'}>
        <void-page-head flush>
          <Trail page={props.service.name} onBack={props.onBack} />
          <h1>Access to {props.service.name}</h1>
          <Show when={props.option !== 'c' && tab() === 'access'}>
            <void-actions><Button variant="filled" onPress={() => setAdding('')}>Add access</Button></void-actions>
          </Show>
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
            <Show when={props.option === 'a'}><TableEditor service={props.service} {...editor} /></Show>
            <Show when={props.option === 'b'}><MatrixEditor service={props.service} {...editor} /></Show>
            <Show when={props.option === 'c'}><PeopleEditor service={props.service} {...editor} /></Show>
          </void-tabs-content>
          <void-tabs-content value="check"><Checker service={props.service} /></void-tabs-content>
          <void-tabs-content value="history">
            <History service={props.service} onRestore={(n) => {
              setEntries(id(), versions(id()).find((v) => v.number === n)!.entries);
              setReview(`Roll back to version ${n}`);
            }} />
          </void-tabs-content>
        </void-tabs>
      </void-page>
      <ChangeBar count={countChanges(changes())} onDiscard={() => setEntries(id(), saved(id()))} onReview={() => setReview('')} />
      <Show when={adding() !== null}>
        <AddDialog service={props.service} who={adding()!} onClose={() => setAdding(null)} />
      </Show>
      <Show when={review() !== null}>
        <ReviewDialog
          name={props.service.name} note={review()!} groups={changes()} onClose={() => setReview(null)}
          onSave={(note) => { save(id(), note); setReview(null); }}
        />
      </Show>
    </>
  );
};

// --- Bundles ----------------------------------------------------------------

export const BundlesPage: Component<{ initial: string; onBack: () => void }> = (props) => {
  const [picked, setPicked] = createSignal(props.initial);
  const [review, setReview] = createSignal(false);
  const bundle = () => bundles().find((b) => b.id === picked())!;
  const change = (patch: (b: Bundle) => Bundle) =>
    setBundles((all) => all.map((b) => (b.id === picked() ? patch(b) : b)));
  const changes = createMemo(() => diffBundles(savedBundles(), bundles()));
  const reach = createMemo(() => new Set(bundle().holders.flatMap((h) => holder(h).members ?? [h])).size);
  const used = () => SERVICES.filter((s) => bundle().capabilities[s.id].length).length;
  return (
    <>
      <void-page>
        <void-page-head flush>
          <Trail page="Bundles" onBack={props.onBack} />
          <h1>Bundles</h1>
          <p>Access that works the same in every service. Kept in Hive.</p>
        </void-page-head>
        <div class="stack">
          <void-segmented-control
            aria-label="Bundle" prop:value={picked()}
            ref={voidOn('void-segmented-control', 'void-change', (e) => setPicked(e.detail.value))}
          >
            <For each={bundles()} keyed={(b) => b.id}>
              {(b) => <void-segmented-control-item value={b().id}>{b().name}</void-segmented-control-item>}
            </For>
          </void-segmented-control>
          <p class="quiet">
            {bundle().about} A change here reaches {plural(reach(), 'person or agent', 'people and agents')} in{' '}
            {plural(used(), 'service')}.
          </p>
          <void-field label="Given to">
            <void-multiselect
              placeholder="Choose teams, people or agents" prop:value={bundle().holders}
              ref={voidOn('void-multiselect', 'void-change', (e) => {
                const holders = [...e.detail.value];
                change((b) => ({ ...b, holders }));
              })}
            >
              <void-multiselect-content>
                <For each={KINDS}>
                  {(k) => (
                    <void-option-group>
                      <void-option-group-label>{k.label}</void-option-group-label>
                      <For each={HOLDERS.filter((h) => h.kind === k.kind)}>
                        {(h) => <void-option value={h.id}>{h.name}</void-option>}
                      </For>
                    </void-option-group>
                  )}
                </For>
              </void-multiselect-content>
            </void-multiselect>
          </void-field>
          <div class="bundle-services">
            <For each={SERVICES}>
              {(s) => (
                <section>
                  <h3>{s.name}</h3>
                  <For each={s.capabilities}>
                    {(c) => (
                      <void-checkbox
                        prop:checked={bundle().capabilities[s.id].includes(c.id)}
                        ref={voidOn('void-checkbox', 'void-change', (e) => {
                          const on = e.detail.checked;
                          change((b) => ({
                            ...b,
                            capabilities: {
                              ...b.capabilities,
                              [s.id]: on ? [...b.capabilities[s.id], c.id] : b.capabilities[s.id].filter((x) => x !== c.id),
                            },
                          }));
                        })}
                      >
                        <Described label={c.label} description={c.description} />
                      </void-checkbox>
                    )}
                  </For>
                </section>
              )}
            </For>
          </div>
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
