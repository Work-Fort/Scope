// SPDX-License-Identifier: Apache-2.0
import { Show, createEffect, createSignal, type Component } from 'solid-js';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';
import { canSignSudoRequests, showSudoWindow } from '../stores/sudo-requests';

/**
 * Settings > General: this device's key for approving `sudo` commands on other
 * machines, and those machines' fixed jobs. Hidden where nothing can sign. The
 * key itself is only shown in the approval window: services' interfaces run in
 * this one, and one of them could show the user a key of its own to put on a
 * server.
 */
const SudoDeviceSettings: Component<{ open: boolean }> = (props) => {
  const [able, setAble] = createSignal(false);
  createEffect(
    () => props.open,
    (open) => {
      if (open) void canSignSudoRequests().then((can) => setAble(can));
    },
  );
  return (
    <Show when={able()}>
      <SettingsGroup label="Sudo approvals">
        <void-rows>
          <void-row data-sudo-device-settings>
            <void-row-text>
              <span>Sudo approvals</span>
              <span data-void-type="caption">
                Servers that have this device’s key accept its answers to agents’ sudo requests.
              </span>
            </void-row-text>
            <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => showSudoWindow('device'))}>
              Show Key…
            </void-button>
          </void-row>
          <void-row data-sudo-jobs-settings>
            <void-row-text>
              <span>Fixed jobs</span>
              <span data-void-type="caption">
                Commands that agents can start or ask for on your servers: recent runs, and a switch to stop each job.
              </span>
            </void-row-text>
            <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => showSudoWindow('jobs'))}>
              Show Jobs…
            </void-button>
          </void-row>
        </void-rows>
      </SettingsGroup>
    </Show>
  );
};

export default SudoDeviceSettings;
