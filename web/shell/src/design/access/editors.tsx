// SPDX-License-Identifier: Apache-2.0
/** The three layouts of the editor. Same data, same actions. */
import { createMemo, createSignal, For, Show, type Component } from 'solid-js';
import { voidOn } from '../../lib/void-events';
import { HOLDERS, type Capability, type Entry, type Holder, type Service } from './data';
import {
  addEntries, bundles, capability, direct, effective, entries, groupsOf, holder, isNew, KINDS, plural, removeEntry, teamsOf, type Reason,
} from './model';
import { Button, Choice, Described, Identity, Place, Source } from './parts';

export interface EditorProps {
  service: Service;
  onAdd: (who?: string) => void;
  onOpenBundle: (id: string) => void;
}

const RowAction: Component<EditorProps & { reason: Reason }> = (props) => (
  <Show
    when={props.reason.entry}
    fallback={
      <Button
        variant="ghost" size="sm" label={`Open the ${props.reason.bundle!.name} bundle`}
        onPress={() => props.onOpenBundle(props.reason.bundle!.id)}
      >
        Open bundle
      </Button>
    }
  >
    {(entry) => (
      <Button
        variant="ghost" size="sm"
        label={`Remove ${capability(props.service, entry().capability).label} from ${holder(entry().holder).name}`}
        onPress={() => removeEntry(props.service.id, entry())}
      >
        Remove
      </Button>
    )}
  </Show>
);

const memberCaption = (h: Holder) =>
  h.kind === 'team' ? `Team, ${plural(h.members!.length, 'member')}` : undefined;

// --- Option A: one table, grouped by holder ---------------------------------

export const TableEditor: Component<EditorProps> = (props) => {
  const [query, setQuery] = createSignal('');
  const [source, setSource] = createSignal('all');
  const groups = createMemo(() => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean);
    return HOLDERS.map((who) => ({
      who,
      rows: direct(props.service.id, who.id).filter((r) => {
        const text = `${who.name} ${capability(props.service, r.capability).label} ${r.place}`.toLowerCase();
        return words.every((w) => text.includes(w))
          && (source() === 'all' || (source() === 'local') === !!r.entry);
      }),
    })).filter((g) => g.rows.length);
  });
  return (
    <div class="stack">
      <div class="filters">
        <void-input
          type="search" placeholder="Find a person, team or capability" aria-label="Filter the table"
          ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))}
        />
        <Choice
          label="Source" value={source()} onChange={setSource}
          options={[
            { value: 'all', label: 'Every source' },
            { value: 'bundle', label: 'From bundles' },
            { value: 'local', label: `Set in ${props.service.name}` },
          ]}
        />
      </div>
      <Show when={groups().length} fallback={<p class="quiet">Nothing matches this filter.</p>}>
        <void-table stack="44rem" class="grouped" aria-label={`Access to ${props.service.name}`}>
          <table>
            <thead>
              <tr>
                <th data-stack="title">Capability</th><th>Where</th><th>Source</th>
                <th data-stack="actions"><span class="sr-only">Actions</span></th>
              </tr>
            </thead>
            <For each={groups()} keyed={(g) => g.who.id}>
              {(g) => (
                <tbody>
                  <tr class="group-row">
                    <th colspan="4" scope="rowgroup">
                      <div class="between">
                        <Identity who={g().who} caption={memberCaption(g().who)} />
                        <Button variant="ghost" size="sm" label={`Add access for ${g().who.name}`} onPress={() => props.onAdd(g().who.id)}>
                          Add
                        </Button>
                      </div>
                    </th>
                  </tr>
                  <For each={g().rows}>
                    {(r) => {
                      const c = capability(props.service, r.capability);
                      return (
                        <tr>
                          <td>{c.label}</td>
                          <td><Place service={props.service} reason={r} placeable={c.placeable} /></td>
                          <td><Source service={props.service} reason={r} /></td>
                          <td class="end"><RowAction {...props} reason={r} /></td>
                        </tr>
                      );
                    }}
                  </For>
                </tbody>
              )}
            </For>
          </table>
        </void-table>
      </Show>
    </div>
  );
};

// --- Option B: capabilities down the side, holders across -------------------

const Cell: Component<{ service: Service; who: Holder; cap: Capability; }> = (props) => {
  const reasons = createMemo(() =>
    effective(props.service.id, props.who.id).filter((r) => r.capability === props.cap.id));
  /** Given everywhere by a bundle or a team, so it can't be changed in this cell. */
  const inherited = () => reasons().find((r) => !r.place && (r.bundle || r.team));
  const local = () => reasons().filter((r) => r.entry && !r.team).map((r) => r.entry!);
  const caption = () => {
    const from = inherited();
    if (from) return from.team ? `via ${from.team.name}` : from.bundle!.name;
    if (local().length) return local().map((x) => x.place).filter(Boolean).join(', ');
    const limited = reasons()[0];
    return limited ? `${limited.place} via ${limited.team!.name}` : '';
  };
  const toggle = (on: boolean) => {
    const entry: Entry = { holder: props.who.id, capability: props.cap.id, place: '' };
    if (on) addEntries(props.service.id, [entry]);
    else local().forEach((x) => removeEntry(props.service.id, x));
  };
  return (
    <span class="cell">
      <void-checkbox
        aria-label={`${props.cap.label}: ${props.who.name}`}
        prop:checked={!!inherited() || local().length > 0}
        prop:disabled={!!inherited()}
        ref={voidOn('void-checkbox', 'void-change', (e) => toggle(e.detail.checked))}
      />
      <Show when={caption()}>{(text) => <span data-void-type="caption">{text()}</span>}</Show>
    </span>
  );
};

export const MatrixEditor: Component<EditorProps> = (props) => {
  const [kind, setKind] = createSignal<string>('team');
  const [one, setOne] = createSignal('design');
  const columns = createMemo(() => HOLDERS.filter((h) => h.kind === kind()));
  const groups = () => groupsOf(props.service.capabilities);
  return (
    <div class="stack">
      <div class="filters matrix-wide">
        <void-segmented-control
          aria-label="Columns" prop:value={kind()}
          ref={voidOn('void-segmented-control', 'void-change', (e) => setKind(e.detail.value))}
        >
          <For each={KINDS}>
            {(k) => <void-segmented-control-item value={k.kind}>{k.label}</void-segmented-control-item>}
          </For>
        </void-segmented-control>
        <p class="quiet">Faded ticks are inherited. The name below says which bundle or team gives them.</p>
      </div>
      <void-table class="matrix matrix-wide" scrollable sticky-column hoverable aria-label={`Who has each capability in ${props.service.name}`}>
        <table>
          <thead>
            <tr>
              <th>Capability</th>
              <For each={columns()}>{(h) => <th class="holder-col">{h.name}</th>}</For>
            </tr>
          </thead>
          <For each={groups()}>
            {(g) => (
              <tbody>
                <tr class="group-row"><th colspan={columns().length + 1} scope="rowgroup">{g.group}</th></tr>
                <For each={g.items}>
                  {(c) => (
                    <tr>
                      <td><Described label={c.label} description={c.description} /></td>
                      <For each={columns()}>
                        {(h) => <td class="holder-col"><Cell service={props.service} who={h} cap={c} /></td>}
                      </For>
                    </tr>
                  )}
                </For>
              </tbody>
            )}
          </For>
        </table>
      </void-table>
      <div class="stack matrix-narrow">
        <void-field label="Show ticks for">
          <Choice
            label="Show ticks for" value={one()} onChange={setOne}
            options={HOLDERS.map((h) => ({ value: h.id, label: h.name }))}
          />
        </void-field>
        <For each={groups()}>
          {(g) => (
            <section>
              <h3>{g.group}</h3>
              <void-rows>
                <For each={g.items}>
                  {(c) => (
                    <void-row>
                      <void-row-text><Described label={c.label} description={c.description} /></void-row-text>
                      <Cell service={props.service} who={holder(one())} cap={c} />
                    </void-row>
                  )}
                </For>
              </void-rows>
            </section>
          )}
        </For>
      </div>
    </div>
  );
};

// --- Option C: pick a holder, see all they can do ---------------------------

interface Section {
  title: string;
  rows: Reason[];
  empty?: string;
  open?: { label: string; go: () => void };
}

export const PeopleEditor: Component<EditorProps> = (props) => {
  const [who, setWho] = createSignal('jonas');
  // Narrow screens show the list or the person, not both.
  const [inside, setInside] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const reasons = createMemo(() => effective(props.service.id, who()));
  const sections = createMemo(() => ([
    { title: `Set in ${props.service.name}`, rows: reasons().filter((r) => r.entry && !r.team),
      empty: `Nothing is set for ${holder(who()).name} in ${props.service.name}.` },
    ...bundles().map((b) => ({
      title: `${b.name} bundle`, rows: reasons().filter((r) => r.bundle === b && !r.team),
      open: { label: 'Open bundle', go: () => props.onOpenBundle(b.id) },
    })),
    ...teamsOf(who()).map((t) => ({
      title: `Through ${t.name}`, rows: reasons().filter((r) => r.team === t),
      open: { label: 'Open team', go: () => { setWho(t.id); } },
    })),
  ] satisfies Section[] as Section[]).filter((s) => s.rows.length || s.empty));
  const count = (id: string) => new Set(effective(props.service.id, id).map((r) => r.capability)).size;
  const shown = (k: Holder['kind']) =>
    HOLDERS.filter((h) => h.kind === k && h.name.toLowerCase().includes(query().toLowerCase()));
  return (
    <div class="people" data-inside={inside() ? '' : undefined}>
      <div class="people-list stack">
        <void-input
          type="search" placeholder="Find a team, person or agent" aria-label="Find a team, person or agent"
          ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))}
        />
        <void-tree
          aria-label="Teams, people and agents" prop:value={who()}
          ref={voidOn('void-tree', 'void-select', (e) => {
            // Not void-change: on a narrow screen the chosen person can be opened again.
            if (!e.detail.value) return;
            setWho(e.detail.value);
            setInside(true);
          })}
        >
          <For each={KINDS.filter((k) => shown(k.kind).length)}>
            {(k) => (
              <void-tree-item open>
                <void-tree-item-label>{k.label}</void-tree-item-label>
                <void-tree-group>
                  <For each={shown(k.kind)}>
                    {(h) => (
                      <void-tree-item value={h.id}>
                        <void-tree-item-label>{h.name}</void-tree-item-label>
                        <void-tree-item-meta>{count(h.id)}</void-tree-item-meta>
                      </void-tree-item>
                    )}
                  </For>
                </void-tree-group>
              </void-tree-item>
            )}
          </For>
        </void-tree>
      </div>
      <section class="people-detail stack" aria-label={`Access of ${holder(who()).name}`}>
        <div class="people-back">
          <Button variant="ghost" size="sm" onPress={() => setInside(false)}>All teams and people</Button>
        </div>
        <div class="between">
          <Identity
            who={holder(who())}
            caption={[
              memberCaption(holder(who())) ?? KINDS.find((k) => k.kind === holder(who()).kind)!.one,
              `can use ${count(who())} of ${props.service.capabilities.length} capabilities`,
            ].join(', ')}
          />
          <Button variant="filled" onPress={() => props.onAdd(who())}>Add access</Button>
        </div>
        <For each={sections()} keyed={(s) => s.title}>
          {(s) => (
            <section>
              <div class="between section-head">
                <h3>{s().title}</h3>
                <Show when={s().open}>
                  {(o) => <Button variant="ghost" size="sm" label={`${o().label}: ${s().title}`} onPress={() => o().go()}>{o().label}</Button>}
                </Show>
              </div>
              <Show when={s().rows.length} fallback={<p class="quiet">{s().empty}</p>}>
                <void-rows>
                  <For each={s().rows}>
                    {(r) => {
                      const c = capability(props.service, r.capability);
                      return (
                        <void-row class="reason">
                          <void-row-text><Described label={c.label} description={c.description} /></void-row-text>
                          <div class="reason-end">
                            <Place service={props.service} reason={r} placeable={c.placeable} />
                            <Show when={r.team}><Source service={props.service} reason={{ ...r, team: undefined }} /></Show>
                            <Show when={!r.team && r.entry && isNew(props.service.id, r.entry)}>
                              <void-badge size="sm" color="success">Not saved</void-badge>
                            </Show>
                            <Show when={r.entry && !r.team}><RowAction {...props} reason={r} /></Show>
                          </div>
                        </void-row>
                      );
                    }}
                  </For>
                </void-rows>
              </Show>
            </section>
          )}
        </For>
        <Show when={!entries(props.service.id).length && !reasons().length}>
          <p class="quiet">No access yet.</p>
        </Show>
      </section>
    </div>
  );
};
