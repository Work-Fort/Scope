// SPDX-License-Identifier: Apache-2.0
/** Small pieces that the shell's screens share. Lists show one page at a time, whatever their size. */
import { createSignal, For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { voidOn } from '../lib/void-events';

export const Button: Component<{
  onPress: () => void; variant?: 'outline' | 'filled' | 'ghost'; size?: 'sm' | 'md'; label?: string;
  disabled?: boolean; children: JSX.Element;
}> = (props) => (
  <void-button
    variant={props.variant ?? 'outline'}
    size={props.size ?? 'md'}
    aria-label={props.label}
    prop:disabled={props.disabled ?? false}
    ref={voidOn('void-button', 'void-click', () => { if (!props.disabled) props.onPress(); })}
  >
    {props.children}
  </void-button>
);

/** A native select in Voidable's frame, for a short, fixed list of plain choices. */
export const Choice: Component<{
  label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void;
}> = (props) => (
  <void-select>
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

export const Segments: Component<{
  label: string; value: string; size?: 'sm' | 'md'; options: Array<{ value: string; label: string }>; onChange: (value: string) => void;
}> = (props) => (
  <void-segmented-control
    size={props.size ?? 'sm'} aria-label={props.label} prop:value={props.value}
    ref={voidOn('void-segmented-control', 'void-change', (e) => props.onChange(e.detail.value))}
  >
    <For each={props.options} keyed={(o) => o.value}>
      {(o) => <void-segmented-control-item value={o().value}>{o().label}</void-segmented-control-item>}
    </For>
  </void-segmented-control>
);

export const Banner: Component<{ color?: 'info' | 'success' | 'warning' | 'error'; children: JSX.Element }> = (props) => (
  <void-banner color={props.color ?? 'info'}>
    <void-banner-description>{props.children}</void-banner-description>
  </void-banner>
);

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

export const Described: Component<{ label: string; description: string; privileged?: boolean }> = (props) => (
  <void-row-text>
    <span class="source">
      {props.label}
      <Show when={props.privileged}><void-badge size="sm" variant="outline" color="warning">Privileged</void-badge></Show>
    </span>
    <span data-void-type="caption">{props.description}</span>
  </void-row-text>
);
