// SPDX-License-Identifier: Apache-2.0
/** What Settings (`sharing-shells.tsx`) and the app's window for shells (`src/shells`) both say. */
import { Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';

export const ACCOUNT_TITLE = 'Account for agents';
/** The name of the separate account. */
export const ACCOUNT_NAME = 'workfort-shell';
export const APPROVER_NOTE = 'You can approve sudo on this computer. Agents could approve their own sudo requests.';
export const NO_ANSWER = 'The separate account does not answer.';

export const Note: Component<{ color: 'caution' | 'error'; name: string; actions?: JSX.Element; children: JSX.Element }> = (props) => (
  <void-banner color={props.color} data-shell-note={props.name}>
    <void-banner-description>
      <span class={['shell-note', `shell-note--${props.color}`]}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3.5 2.5 20h19zM12 10v4.5M12 17.25h.01" />
        </svg>
        <span>{props.children}</span>
      </span>
    </void-banner-description>
    <Show when={props.actions}><void-banner-actions>{props.actions}</void-banner-actions></Show>
  </void-banner>
);
