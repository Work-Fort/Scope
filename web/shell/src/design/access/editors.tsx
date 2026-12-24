// SPDX-License-Identifier: Apache-2.0
/** The editor: pick a team, person or agent, see all they can do and where it comes from. */
import { createMemo, createSignal, For, Show, type Component } from 'solid-js';
import { voidOn } from '../../lib/void-events';
import { HOLDERS, type Entry, type Service } from './data';
import {
  aboutHolder, capability, direct, effective, entries, entryLabel, entryWhere, findHolders, fits, groupsOf, holder, isNew,
  bundles, matcher, number, plural, removeEntry, setHere, sourceName, teamsOf, type Reason,
} from './model';
import { Button, Choice, Described, Identity, initials, KindTabs, paged, Pager, Search, type KindFilter } from './parts';

export interface EditorProps {
  service: Service;
  onAdd: (who: string) => void;
  onLimit: (entry: Entry) => void;
  onOpenBundle: (id: string) => void;
}

/** The list on the left: search first, then a short list of those with something set here. */
const HolderList: Component<{ service: Service; value: string; onChange: (id: string) => void }> = (props) => {
  const [query, setQuery] = createSignal('');
  const [kind, setKind] = createSignal<KindFilter>('all');
  const [everyone, setEveryone] = createSignal(false);
  const here = createMemo(() => setHere(props.service.id));
  // A search always looks through everyone, so nobody is hidden by the short list.
  const list = createMemo(() => {
    const from = query().trim() ? findHolders(query()) : everyone() ? HOLDERS : here();
    return kind() === 'all' ? from : from.filter((h) => h.kind === kind());
  });
  const pages = paged(list, 8);
  const count = (id: string) => new Set(effective(props.service.id, id).map((r) => r.capability)).size;
  return (
    <div class="people-list stack">
      <Search label={`Search ${number(HOLDERS.length)} teams, people and agents`} onInput={(q) => { setQuery(q); pages.go(1); }} />
      <KindTabs value={kind()} onChange={(k) => { setKind(k); pages.go(1); }} />
      <Show
        when={!query().trim()}
        fallback={<p class="quiet" aria-live="polite">{plural(list().length, 'match', 'matches')} among everyone</p>}
      >
        <Choice
          label="Show" value={everyone() ? 'all' : 'here'} onChange={(v) => { setEveryone(v === 'all'); pages.go(1); }}
          options={[
            { value: 'here', label: `With access set in ${props.service.name} (${number(here().length)})` },
            { value: 'all', label: `Everyone (${number(HOLDERS.length)})` },
          ]}
        />
      </Show>
      <Show when={list().length} fallback={<p class="quiet">No name matches. Check the spelling or the filter.</p>}>
        <void-tree
          aria-label="Teams, people and agents" prop:value={props.value}
          ref={voidOn('void-tree', 'void-select', (e) => { if (e.detail.value) props.onChange(e.detail.value); })}
        >
          <For each={pages.items()}>
            {(h) => (
              <void-tree-item value={h.id}>
                <void-avatar size="sm" initials={initials(h.name)} alt="" aria-hidden="true" />
                <void-tree-item-label>{h.name}</void-tree-item-label>
                <void-tree-item-description>{aboutHolder(h)}</void-tree-item-description>
                <void-tree-item-meta title="Capabilities they can use">{count(h.id)}</void-tree-item-meta>
              </void-tree-item>
            )}
          </For>
        </void-tree>
      </Show>
      <Pager of={pages} label="Pages of teams, people and agents" />
    </div>
  );
};

/** Something set in this service for this holder: the only rows with controls. */
const EntryRow: Component<EditorProps & { entry: Entry }> = (props) => {
  const cap = () => (props.entry.capability ? capability(props.service, props.entry.capability) : undefined);
  const bundle = () => bundles().find((b) => b.id === props.entry.bundle);
  const about = () => {
    if (cap()) return cap()!.description;
    const all = bundle()!.capabilities[props.service.id];
    const given = all.filter((c) => fits(capability(props.service, c), props.entry.scope)).length;
    return given === all.length ? `Gives ${plural(given, 'capability', 'capabilities')}.` : `Gives ${given} of its ${all.length} capabilities here.`;
  };
  const label = () => entryLabel(props.service, props.entry);
  const locked = () => cap()?.privileged || bundle()?.capabilities[props.service.id].some((c) => capability(props.service, c).privileged);
  return (
    <void-row class="reason">
      <void-row-text>
        <Described label={label()} description={about()} privileged={cap()?.privileged} />
        <span class="source">
          <span>{entryWhere(props.service, props.entry)}</span>
          <Show when={isNew(props.service.id, props.entry)}><void-badge size="sm" color="success">Not saved</void-badge></Show>
        </span>
      </void-row-text>
      <div class="reason-end">
        <Show when={!locked()}>
          <Button size="sm" label={`Change where: ${label()}`} onPress={() => props.onLimit(props.entry)}>Change where</Button>
        </Show>
        <Button variant="ghost" size="sm" label={`Remove ${label()}`} onPress={() => removeEntry(props.service.id, props.entry)}>Remove</Button>
      </div>
    </void-row>
  );
};

const distinct = (rows: Reason[]) => new Set(rows.map((r) => r.capability)).size;
/** Through a team, access is split by what gave it to the team; in a bundle, by the service's own groups. */
const partsOf = (s: Service, rows: Reason[]) => groupsOf(rows.map((r) => {
  const c = capability(s, r.capability);
  const where = r.entry ? `, ${entryWhere(s, r.entry)}` : '';
  return { label: c.label, group: r.team ? `${sourceName(s, r)}${where}` : c.group };
}));

interface Section { key: string; title: string; rows: Reason[]; open?: { label: string; go: () => void } }

export const PeopleEditor: Component<EditorProps> = (props) => {
  const [who, setWho] = createSignal('jonas-reed');
  // Narrow screens show the list or the person, not both.
  const [inside, setInside] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const reasons = createMemo(() => effective(props.service.id, who()));
  const usable = createMemo(() => new Set(reasons().map((r) => r.capability)).size);
  const hit = createMemo(() => {
    const test = matcher(query());
    const ids = new Set(props.service.capabilities.filter((c) => test(`${c.label} ${c.description} ${c.group}`)).map((c) => c.id));
    return (id: string) => ids.has(id);
  });
  const own = createMemo(() => entries(props.service.id).filter((x) => x.holder === who()
    && (x.capability ? hit()(x.capability) : bundles().find((b) => b.id === x.bundle)!.capabilities[props.service.id].some(hit()))));
  /** Inherited access, one section per bundle or team. Read-only here. */
  const sections = createMemo(() => [
    ...bundles().map((b): Section => ({
      key: b.id, title: `${b.name} bundle, from Hive`,
      rows: direct(props.service.id, who()).filter((r) => r.bundle === b && !r.entry && hit()(r.capability)),
      open: { label: 'Open bundle', go: () => props.onOpenBundle(b.id) },
    })),
    ...teamsOf(who()).map((t): Section => ({
      key: t.id, title: `Through ${t.name}`,
      rows: reasons().filter((r) => r.team === t && hit()(r.capability)),
      open: { label: 'Open team', go: () => { setWho(t.id); } },
    })),
  ].filter((s) => s.rows.length));
  return (
    <div class="people" data-inside={inside() ? '' : undefined}>
      <HolderList service={props.service} value={who()} onChange={(id) => { setWho(id); setInside(true); }} />
      <section class="people-detail stack" aria-label={`Access of ${holder(who()).name}`}>
        <div class="people-back">
          <Button variant="ghost" size="sm" onPress={() => setInside(false)}>Back to the list</Button>
        </div>
        <div class="between">
          <Identity size="lg" who={holder(who())} />
          <Button variant="filled" onPress={() => props.onAdd(who())}>Add access</Button>
        </div>
        <p>
          Can use <span class="strong">{usable()} of {props.service.capabilities.length}</span> capabilities
          in {props.service.name}{usable() ? ', and nothing else' : ''}.
        </p>
        <Show when={reasons().length > 6}>
          <Search label="Search what they can do" onInput={setQuery} />
        </Show>
        <section>
          <h3>Set in {props.service.name}</h3>
          <Show
            when={own().length}
            fallback={<p class="quiet">{query() ? 'Nothing here matches.' : `Nothing is set for ${holder(who()).name} in ${props.service.name}.`}</p>}
          >
            <void-rows>
              <For each={own()}>{(x) => <EntryRow {...props} entry={x} />}</For>
            </void-rows>
          </Show>
        </section>
        <Show when={sections().length}>
          <section>
            <h3>Inherited</h3>
            <void-accordion multiple>
              <For each={sections()} keyed={(s) => s.key}>
                {(s) => (
                  <void-accordion-item prop:open={!!query().trim()}>
                    <void-accordion-trigger>
                      <span class="between trigger">
                        <span>{s().title}</span>
                        <span data-void-type="caption">{plural(distinct(s().rows), 'capability', 'capabilities')}</span>
                      </span>
                    </void-accordion-trigger>
                    <void-accordion-content>
                      <div class="inherited">
                        <For each={partsOf(props.service, s().rows)} keyed={(g) => g.group}>
                          {(g) => (
                            <div>
                              <span class="field-label">{g().group}</span>
                              <ul>
                                <For each={g().items}>
                                  {(c) => <li>{c.label}</li>}
                                </For>
                              </ul>
                            </div>
                          )}
                        </For>
                      </div>
                      <Show when={s().open}>
                        {(o) => <Button size="sm" label={`${o().label}: ${s().title}`} onPress={() => o().go()}>{o().label}</Button>}
                      </Show>
                    </void-accordion-content>
                  </void-accordion-item>
                )}
              </For>
            </void-accordion>
          </section>
        </Show>
      </section>
    </div>
  );
};
