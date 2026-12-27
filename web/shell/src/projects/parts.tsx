// SPDX-License-Identifier: Apache-2.0
/** Pieces that the pages of the wizard share. */
import { For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button, Described } from '../access/parts';
import { voidOn } from '../lib/void-events';
import { ProvisioningFailure } from './api';

export { Button, Described };

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');
/** `what` is the service and the thing it can't do when it has no route for it. */
export const failureText = (e: unknown, what: string) =>
  e instanceof ProvisioningFailure && e.unsupported ? `${what} yet. It may need an update.` : errorText(e);

export interface Option { value: string; title: string; about: string; disabled?: boolean }

/** Every choice at once, with the current one marked. */
export const Options: Component<{
  label: string; value: string; options: Option[]; onChange: (value: string) => void; name: string;
}> = (props) => (
  <div class="project-options" data-options={props.name}>
    <void-radio-group
      label={props.label} name={props.name} prop:value={props.value}
      ref={voidOn('void-radio-group', 'void-change', (e) => { if (e.detail.value) props.onChange(e.detail.value); })}
    >
      <For each={props.options} keyed={(o) => o.value}>
        {(o) => (
          <void-radio
            value={o().value} prop:disabled={o().disabled ?? false}
            class={['project-option', { 'project-option--on': o().value === props.value }]}
          >
            <Described label={o().title} description={o().about} />
          </void-radio>
        )}
      </For>
    </void-radio-group>
  </div>
);

export const Text: Component<{
  label: string; value: string; onInput: (value: string) => void; name: string;
  helper?: string; error?: string; placeholder?: string; type?: 'text' | 'url' | 'password'; mono?: boolean;
}> = (props) => (
  <void-field label={props.label} helper={props.helper} error={props.error || undefined}>
    <void-input
      type={props.type ?? 'text'} name={props.name} data-field={props.name} placeholder={props.placeholder}
      autocomplete={props.type === 'password' ? 'off' : undefined} spellcheck={false} autocapitalize="off"
      prop:value={props.value}
      ref={voidOn('void-input', 'void-input', (e) => props.onInput(e.detail.value))}
    />
  </void-field>
);

/** A part of the project that can be left out, with its own choices below it. */
export const Part: Component<{
  name: string; title: string; about: string; on: boolean; locked?: string; onChange: (on: boolean) => void; children?: JSX.Element;
}> = (props) => (
  <section class="project-part" data-part={props.name}>
    <div class="project-part__head">
      <Described label={props.title} description={props.locked || props.about} />
      <void-switch
        aria-label={props.title} prop:checked={props.on} prop:disabled={!!props.locked}
        ref={voidOn('void-switch', 'void-change', (e) => props.onChange(e.detail.checked))}
      />
    </div>
    <Show when={props.on && props.children}><div class="project-part__body">{props.children}</div></Show>
  </section>
);

export const Notice: Component<{ color?: 'info' | 'warning' | 'error' | 'success'; name?: string; children: JSX.Element }> = (props) => (
  <void-alert color={props.color ?? 'info'} role={props.color === 'error' ? 'alert' : 'status'} data-notice={props.name}>
    <void-alert-description>{props.children}</void-alert-description>
  </void-alert>
);

/** Facts to read before a decision: what it is on the left, how it is on the right. */
export const Facts: Component<{ rows: Array<[string, string]>; name: string }> = (props) => (
  <dl class="project-facts" data-facts={props.name}>
    <For each={props.rows} keyed={(r) => r[0]}>
      {(r) => <div><dt>{r()[0]}</dt><dd>{r()[1]}</dd></div>}
    </For>
  </dl>
);
