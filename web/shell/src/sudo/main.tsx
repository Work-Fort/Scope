// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window for agents' `sudo` requests (Linux). It has its own
 * page, not a route of the shell: the fort services' web interfaces run in the
 * shell and must never get to approve anything (`src-tauri/src/sudo_approval`).
 */
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '@voidable/theme/themes/capsule.css';
import '@voidable/theme/themes/console.css';
import '@voidable/theme/themes/dune.css';
import '@voidable/theme/themes/iris.css';
import '@voidable/theme/themes/orbit.css';
import '@voidable/theme/themes/paper.css';
import '@voidable/theme/themes/void.css';
import '@voidable/theme/skins/loft.css';
import '@voidable/theme/skins/slab.css';
import '../global.css';
import './sudo.css';
import { render } from '@solidjs/web';
import '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import SudoWindow from './sudo-window';

installTheme(null);
render(() => <SudoWindow />, document.getElementById('app')!);
