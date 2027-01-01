// SPDX-License-Identifier: Apache-2.0
import { Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';

/**
 * Settings that belong together: rows in one frame. `label` names them to a screen reader, and with `heading` also
 * on the screen, with `actions` at its right. `empty`: there are no rows, so no frame either.
 */
const SettingsGroup: Component<{
  label: string; heading?: boolean; name?: string; actions?: JSX.Element; empty?: boolean; children: JSX.Element;
}> = (props) => (
  <div class="settings-group" data-group={props.name}>
    <Show when={props.heading}>
      <div class="settings-group__heading">
        <h3 class="settings-group__title">{props.label}</h3>
        {props.actions}
      </div>
    </Show>
    <Show when={!props.empty}>
      <void-panel variant="bordered" aria-label={props.label}>
        <void-panel-body>{props.children}</void-panel-body>
      </void-panel>
    </Show>
  </div>
);

export default SettingsGroup;
