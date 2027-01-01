// SPDX-License-Identifier: Apache-2.0
import type { Component } from 'solid-js';
import type { JSX } from '@solidjs/web';

export const Icon: Component<{ children: JSX.Element }> = (props) => (
  <svg
    class="sharing__icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
  >
    {props.children}
  </svg>
);
export const Chevron: Component = () => <Icon><path d="m9 5 7 7-7 7" /></Icon>;
