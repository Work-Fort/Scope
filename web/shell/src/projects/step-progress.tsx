// SPDX-License-Identifier: Apache-2.0
/**
 * A list of steps that something else carries out, each with its state, its
 * progress and what can be done about it. It knows nothing about projects, so
 * that it can move to `@voidable/ui`; `void-stepper` is for the pages of a wizard.
 */
import { For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';

export interface ProgressStep {
  id: string;
  title: string;
  /** What kind of thing it is, or what it waits for. */
  caption?: string;
  state: { text: string; color: 'default' | 'success' | 'info' | 'warning' | 'error'; pulse?: boolean };
  /** 0 to 100, when it is known. */
  percent?: number;
  /** Why it stopped. */
  problem?: string;
}

export const StepProgress: Component<{
  label: string;
  steps: ProgressStep[];
  /** Buttons and links at the end of a step. */
  actions?: (id: string) => JSX.Element;
  /** Below a step, for example a question about it. */
  detail?: (id: string) => JSX.Element;
}> = (props) => (
  <ol class="step-progress" aria-label={props.label}>
    <For each={props.steps} keyed={(s) => s.id}>
      {(step) => (
        <li class="step-progress__step" data-step={step().id}>
          <div class="step-progress__line">
            <void-row-text>
              <span>{step().title}</span>
              <Show when={step().caption}><span data-void-type="caption">{step().caption}</span></Show>
            </void-row-text>
            <div class="step-progress__end">
              <void-state color={step().state.color} prop:pulse={step().state.pulse ?? false}>{step().state.text}</void-state>
              {props.actions?.(step().id)}
            </div>
          </div>
          <Show when={step().percent !== undefined}>
            <void-progress size="sm" prop:value={step().percent ?? 0} aria-label={`Progress of ${step().title}`} />
          </Show>
          <Show when={step().problem}><p class="step-progress__problem">{step().problem}</p></Show>
          {props.detail?.(step().id)}
        </li>
      )}
    </For>
  </ol>
);
