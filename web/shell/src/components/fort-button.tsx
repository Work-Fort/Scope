// SPDX-License-Identifier: Apache-2.0
import type { Component } from 'solid-js';
import { fortLabel } from '../lib/forts';

/** A fort's first letter, as its picture. */
export const FortInitial: Component<{ label: string }> = (props) => (
  <span class="fort-initial" aria-hidden="true">{[...props.label.trim()][0]?.toUpperCase()}</span>
);

/** The open fort; opens the list of all of them. */
const FortButton: Component<{ fort: string; ref: (el: HTMLButtonElement) => void; onOpen: () => void }> = (props) => (
  <button
    type="button"
    class="app-launcher__fort"
    data-action="forts"
    aria-label={`Fort: ${fortLabel(props.fort)}. Switch fort`}
    ref={(el) => props.ref(el)}
    onClick={() => props.onOpen()}
  >
    <FortInitial label={fortLabel(props.fort)} />
    <span class="app-launcher__fort-text">
      <span class="app-launcher__fort-kind">Fort</span>
      <span class="app-launcher__fort-name" title={fortLabel(props.fort)}>{fortLabel(props.fort)}</span>
    </span>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="6 3.5 10.5 8 6 12.5" />
    </svg>
  </button>
);

export default FortButton;
