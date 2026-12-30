// SPDX-License-Identifier: Apache-2.0
/** Shared pieces of the mock-up. Names and props stay free of access words where they could move to Voidable. */
import { createMemo, createSignal, For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { voidOn } from '../../lib/void-events';
import { HOLDERS, type Holder, type HolderKind, type Scope, type Service } from './data';
import { aboutHolder, findHolders, KINDS, matcher, number, type DiffGroup } from './model';

export const initials = (name: string) =>
  name.split(/[\s-]+/).map((w) => w[0]!.toUpperCase()).slice(0, 2).join('');

export const Button: Component<{
  onPress: () => void; variant?: 'outline' | 'filled' | 'ghost'; size?: 'sm' | 'md'; label?: string;
  disabled?: boolean; children: JSX.Element;
}> = (props) => (
  <void-button
    variant={props.variant ?? 'outline'}
    size={props.size ?? 'md'}
    aria-label={props.label}
    prop:disabled={props.disabled ?? false}
    ref={voidOn('void-button', 'void-click', () => props.onPress())}
  >
    {props.children}
  </void-button>
);

/** A native select in Voidable's frame, for a short, fixed list of plain choices. */
export const Choice: Component<{
  label: string; value: string; options: Array<{ value: string; label: string }>;
  size?: 'sm' | 'md'; onChange: (value: string) => void;
}> = (props) => (
  <void-select size={props.size ?? 'md'}>
    <select aria-label={props.label} onChange={(e) => props.onChange(e.currentTarget.value)}>
      <For each={props.options} keyed={(o) => o.value}>
        {(o) => <option value={o().value} selected={o().value === props.value}>{o().label}</option>}
      </For>
    </select>
  </void-select>
);

export const Search: Component<{ label: string; onInput: (query: string) => void }> = (props) => (
  <void-input
    type="search" placeholder={props.label} aria-label={props.label}
    ref={voidOn('void-input', 'void-input', (e) => props.onInput(e.detail.value))}
  />
);

// --- Paging -----------------------------------------------------------------

export interface Paged<T> { items: () => T[]; total: () => number; page: () => number; size: number; go: (page: number) => void }
/** One page of a list. Only that page is ever in the document. */
export function paged<T>(list: () => T[], size: number): Paged<T> {
  const [wanted, go] = createSignal(1);
  // A list that got shorter shows its last page.
  const page = () => Math.min(wanted(), Math.max(1, Math.ceil(list().length / size)));
  return { items: () => list().slice((page() - 1) * size, page() * size), total: () => list().length, page, size, go };
}
export const Pager: Component<{ of: Paged<unknown>; label: string }> = (props) => (
  <Show when={props.of.total() > props.of.size}>
    <div role="group" aria-label={props.label}>
      <void-pagination
        size="sm" landmark="none" siblings={0}
        total-items={props.of.total()} page-size={props.of.size} prop:value={props.of.page()}
        ref={voidOn('void-pagination', 'void-change', (e) => props.of.go(e.detail.value))}
      />
    </div>
  </Show>
);

// --- People, agents and teams -----------------------------------------------

export const Identity: Component<{ who: Holder; caption?: string; size?: 'sm' | 'md' | 'lg' }> = (props) => (
  <void-identity size={props.size ?? 'md'}>
    <void-avatar initials={initials(props.who.name)} alt="" aria-hidden="true" />
    <void-row-text>
      <span>{props.who.name}</span>
      <span data-void-type="caption">{props.caption ?? aboutHolder(props.who)}</span>
    </void-row-text>
  </void-identity>
);

export type KindFilter = HolderKind | 'all';
export const KindTabs: Component<{ value: KindFilter; onChange: (kind: KindFilter) => void }> = (props) => (
  <void-segmented-control
    size="sm" aria-label="Kind" prop:value={props.value}
    ref={voidOn('void-segmented-control', 'void-change', (e) => props.onChange(e.detail.value as KindFilter))}
  >
    <void-segmented-control-item value="all">All</void-segmented-control-item>
    <For each={KINDS}>{(k) => <void-segmented-control-item value={k.kind}>{k.label}</void-segmented-control-item>}</For>
  </void-segmented-control>
);

const SHORT = 5;
/** Search as you type, then choose from a few results. Never lists everyone. */
export const HolderPicker: Component<{
  label: string; value: string; from?: Holder[]; optional?: boolean; onChange: (id: string) => void;
}> = (props) => {
  const [query, setQuery] = createSignal('');
  const from = () => props.from ?? HOLDERS;
  const found = createMemo(() => (query().trim() ? findHolders(query(), from()) : []));
  const chosen = () => HOLDERS.find((h) => h.id === props.value);
  const hint = () => {
    if (!query().trim()) return `Type a name to search ${number(from().length)}${props.optional ? '. Optional.' : '.'}`;
    if (found().length > SHORT) return `${SHORT} of ${number(found().length)} matches. Keep typing to narrow it down.`;
    return found().length ? undefined : `Nobody matches “${query()}”.`;
  };
  return (
    <Show
      when={chosen()}
      fallback={
        <div class="holder-picker">
          <void-field label={props.label}>
            <void-input type="search" ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))} />
            <Show when={hint()}>{(text) => <void-field-helper>{text()}</void-field-helper>}</Show>
          </void-field>
          <Show when={found().length}>
            <void-list aria-label={`Matches for ${query()}`}>
              <For each={found().slice(0, SHORT)}>
                {(h) => (
                  <void-list-item interactive ref={voidOn('void-list-item', 'void-click', () => { setQuery(''); props.onChange(h.id); })}>
                    <Identity size="sm" who={h} />
                  </void-list-item>
                )}
              </For>
            </void-list>
          </Show>
        </div>
      }
    >
      {(who) => (
        <div class="holder-picker">
          <span class="field-label">{props.label}</span>
          <div class="between chosen">
            <Identity who={who()} />
            <Button variant="ghost" size="sm" label={`Choose someone other than ${who().name}`} onPress={() => props.onChange('')}>
              {props.optional ? 'Clear' : 'Change'}
            </Button>
          </div>
        </div>
      )}
    </Show>
  );
};

// --- Capabilities and places ------------------------------------------------

export const Described: Component<{ label: string; description: string; privileged?: boolean }> = (props) => (
  <void-row-text>
    <span class="source">
      {props.label}
      <Show when={props.privileged}><void-badge size="sm" variant="outline" color="warning">Privileged</void-badge></Show>
    </span>
    <span data-void-type="caption">{props.description}</span>
  </void-row-text>
);

/** One field per scope key. Takes a name or a pattern; suggests known names. */
export const WhereFields: Component<{
  service: Service; value: Scope; keys?: string[]; off?: string; onChange: (scope: Scope) => void;
}> = (props) => {
  const [typed, setTyped] = createSignal<Scope>({});
  const usable = (key: string) => !props.off && (!props.keys || props.keys.includes(key));
  const set = (key: string, text: string) => {
    setTyped((t) => ({ ...t, [key]: text }));
    props.onChange({ ...props.value, [key]: text });
  };
  const suggestions = (values: string[], key: string) => {
    const hit = matcher(typed()[key] ?? '');
    return values.filter(hit).slice(0, 8);
  };
  return (
    <div class="scope-fields">
      <div class="pair">
        <For each={props.service.scopeKeys}>
          {(k) => (
            <void-field label={k.label}>
              <void-combobox
                allow-custom placeholder={!props.off && !usable(k.key) ? 'Doesn’t apply here' : k.all[0]!.toUpperCase() + k.all.slice(1)}
                prop:value={props.value[k.key] ?? ''} prop:disabled={!usable(k.key)}
                ref={[
                  voidOn('void-combobox', 'void-input', (e) => set(k.key, e.detail.value)),
                  voidOn('void-combobox', 'void-change', (e) => set(k.key, e.detail.value)),
                ]}
              >
                <void-combobox-content>
                  <For each={suggestions(k.values, k.key)}>{(v) => <void-option value={v}>{v}</void-option>}</For>
                </void-combobox-content>
              </void-combobox>
            </void-field>
          )}
        </For>
      </div>
      <p data-void-type="caption">
        {props.off ?? `Empty means everything. Use * for any text, for example ${props.service.scopeKeys.map((k) => k.example).join(' or ')}.`}
      </p>
    </div>
  );
};

// --- Changes ----------------------------------------------------------------

export const Lines: Component<{ title: string; groups: DiffGroup[]; empty: string }> = (props) => {
  const pages = paged(() => props.groups, 5);
  return (
    <Show when={props.groups.length} fallback={<p class="quiet">{props.empty}</p>}>
      <void-diff wrap>
        <void-diff-title>{props.title}</void-diff-title>
        <For each={pages.items()}>
          {(g) => (
            <void-diff-hunk>
              <void-diff-header>{g.title}</void-diff-header>
              <For each={g.lines}>
                {(l) => (
                  <void-diff-line kind={l.kind}>
                    {l.text}
                    {l.kind === 'add' ? <ins>{l.mark}</ins> : <del>{l.mark}</del>}
                  </void-diff-line>
                )}
              </For>
            </void-diff-hunk>
          )}
        </For>
      </void-diff>
      <Pager of={pages} label="Pages of changes" />
    </Show>
  );
};

/** Stays at the bottom of the page while there is something to save. */
export const ChangeBar: Component<{ count: number; onDiscard: () => void; onReview: () => void }> = (props) => (
  <Show when={props.count > 0}>
    <div class="change-bar" role="region" aria-label="Unsaved changes">
      <span class="strong">{props.count === 1 ? '1 unsaved change' : `${number(props.count)} unsaved changes`}</span>
      <void-actions>
        <Button variant="ghost" onPress={props.onDiscard}>Discard</Button>
        <Button variant="filled" onPress={props.onReview}>Review and save</Button>
      </void-actions>
    </div>
  </Show>
);
