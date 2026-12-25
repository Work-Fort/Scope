// SPDX-License-Identifier: Apache-2.0
import { For, type Component } from 'solid-js';
import { reveal, type RevealMode } from './reveal';

/** Text from an agent or another machine, as plain text with its hidden characters made visible. */
export const Plain: Component<{ text: string; mode?: RevealMode }> = (props) => (
  <span class="sudo-plain">
    <For each={reveal(props.text, props.mode ?? 'line')}>
      {(p) => (p.hidden ? <mark class="sudo-hidden">{p.text}</mark> : <>{p.text}</>)}
    </For>
  </span>
);
