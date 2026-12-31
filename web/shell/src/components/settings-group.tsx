// SPDX-License-Identifier: Apache-2.0
import { Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';

/** Settings that belong together: rows in one frame. `label` names them to a screen reader, and with `heading` also on the screen. */
const SettingsGroup: Component<{ label: string; heading?: boolean; name?: string; children: JSX.Element }> = (props) => (
  <div class="settings-group" data-group={props.name}>
    <Show when={props.heading}><h3 class="settings-group__title">{props.label}</h3></Show>
    <void-panel variant="bordered" aria-label={props.label}>
      <void-panel-body>{props.children}</void-panel-body>
    </void-panel>
  </div>
);

export default SettingsGroup;
