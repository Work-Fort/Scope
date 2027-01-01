// SPDX-License-Identifier: Apache-2.0
import type { Component } from 'solid-js';
import { voidOn } from '../lib/void-events';
import MenuIcon from './menu-icon';
import type { SettingsTab } from './settings-dialog';

/** The top bar's menu for the pages that have no top bar: what works without a session. */
const PreShellMenu: Component<{ onOpen: (tab: SettingsTab) => void }> = (props) => (
  <void-dropdown-menu align="end">
    <void-dropdown-menu-trigger>
      <void-button variant="ghost" aria-label="Menu">
        <MenuIcon />
      </void-button>
    </void-dropdown-menu-trigger>
    <void-dropdown-menu-content>
      <void-dropdown-menu-item value="settings" ref={voidOn('void-dropdown-menu-item', 'void-select', () => props.onOpen('general'))}>
        Settings…
      </void-dropdown-menu-item>
      <void-dropdown-menu-item value="about" ref={voidOn('void-dropdown-menu-item', 'void-select', () => props.onOpen('about'))}>
        About…
      </void-dropdown-menu-item>
    </void-dropdown-menu-content>
  </void-dropdown-menu>
);

export default PreShellMenu;
