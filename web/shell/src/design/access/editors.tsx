// SPDX-License-Identifier: Apache-2.0
/** The editor: pick a team, person or agent, see all they can do and where it comes from. */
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

// --- Pick a holder, see all they can do -------------------------------------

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
