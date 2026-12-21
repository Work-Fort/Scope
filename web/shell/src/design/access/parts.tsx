// SPDX-License-Identifier: Apache-2.0
/** Shared pieces of the mock-up. Names and props stay free of access words so they can move to Voidable. */
import { For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { voidOn } from '../../lib/void-events';
import { bundles, holder, isNew, KINDS, movePlace, placeText, type DiffGroup, type Reason } from './model';
import type { Holder, Service } from './data';

const initials = (name: string) =>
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

/** A native select in Voidable's frame, for a short list of plain choices. */
export const Choice: Component<{
  label: string; value: string; options: Array<{ value: string; label: string }>;
  size?: 'sm' | 'md'; onChange: (value: string) => void;
}> = (props) => (
  <void-select size={props.size ?? 'md'}>
    <select aria-label={props.label} onChange={(e) => props.onChange(e.currentTarget.value)}>
      <For each={props.options}>
        {(o) => <option value={o.value} selected={o.value === props.value}>{o.label}</option>}
      </For>
    </select>
  </void-select>
);

export const Identity: Component<{ who: Holder; caption?: string }> = (props) => (
  <span class="identity">
    <void-avatar size="sm" initials={initials(props.who.name)} alt="" aria-hidden="true" data-kind={props.who.kind} />
    <span class="two-line">
      <span class="strong">{props.who.name}</span>
      <span data-void-type="caption">
        {props.caption ?? KINDS.find((k) => k.kind === props.who.kind)!.one}
      </span>
    </span>
  </span>
);

export const Described: Component<{ label: string; description: string }> = (props) => (
  <span class="two-line">
    <span>{props.label}</span>
    <span data-void-type="caption">{props.description}</span>
  </span>
);

/** Which layer an entry comes from. Grey tag: inherited. Blue badge: set in this service. */
export const Source: Component<{ service: Service; reason: Reason }> = (props) => (
  <span class="source">
    <Show
      when={props.reason.bundle}
      fallback={<void-badge size="sm" variant="outline" color="info">Set in {props.service.name}</void-badge>}
    >
      {(b) => <void-tag size="sm">{b().name} bundle</void-tag>}
    </Show>
    <Show when={props.reason.team}>{(t) => <span data-void-type="caption">through {t().name}</span>}</Show>
    <Show when={props.reason.entry && isNew(props.service.id, props.reason.entry)}>
      <void-badge size="sm" color="success">Not saved</void-badge>
    </Show>
  </span>
);

/** Where an entry applies: a select when it can be changed here, else plain text. */
export const Place: Component<{ service: Service; reason: Reason; placeable?: boolean }> = (props) => (
  <Show
    when={!props.reason.team && props.placeable && props.reason.entry}
    fallback={<span>{props.reason.place || 'Everywhere'}</span>}
  >
    {(entry) => (
      <Choice
        size="sm"
        label={`Where: ${holder(entry().holder).name}`}
        value={entry().place}
        options={[{ value: '', label: 'Everywhere' }, ...props.service.places.map((p) => ({ value: p, label: p }))]}
        onChange={(v) => movePlace(props.service.id, entry(), v)}
      />
    )}
  </Show>
);

export const Lines: Component<{ title: string; groups: DiffGroup[]; empty: string }> = (props) => (
  <Show when={props.groups.length} fallback={<p class="quiet">{props.empty}</p>}>
    <void-diff wrap>
      <void-diff-title>{props.title}</void-diff-title>
      <For each={props.groups}>
        {(g) => (
          <void-diff-hunk>
            <void-diff-header>{g.title}</void-diff-header>
            <For each={g.lines}>
              {(l) => (
                <void-diff-line kind={l.kind}>
                  {l.text}
                  <Show when={l.kind} fallback={l.mark}>
                    {l.kind === 'add' ? <ins>{l.mark}</ins> : <del>{l.mark}</del>}
                  </Show>
                </void-diff-line>
              )}
            </For>
          </void-diff-hunk>
        )}
      </For>
    </void-diff>
  </Show>
);

/** Stays at the bottom of the page while there is something to save. */
export const ChangeBar: Component<{ count: number; onDiscard: () => void; onReview: () => void }> = (props) => (
  <Show when={props.count > 0}>
    <div class="change-bar" role="region" aria-label="Unsaved changes">
      <span class="strong">{props.count === 1 ? '1 unsaved change' : `${props.count} unsaved changes`}</span>
      <void-actions>
        <Button variant="ghost" onPress={props.onDiscard}>Discard</Button>
        <Button variant="filled" onPress={props.onReview}>Review and save</Button>
      </void-actions>
    </div>
  </Show>
);

export const bundleNames = (who: string) => bundles().filter((b) => b.holders.includes(who)).map((b) => b.name);
export { placeText };
