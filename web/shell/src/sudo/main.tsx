// SPDX-License-Identifier: Apache-2.0
/**
 * The window for agents' `sudo` requests (Linux and Android). It has its own
 * page, not a route of the shell: the fort services' web interfaces run in the
 * shell and must never get to approve anything (`src-tauri/src/sudo_approval`,
 * `SudoApprovalActivity.kt`).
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
import '@voidable/highlight/styles.css';
import '../global.css';
import './sudo.css';
import { startHost } from '../lib/host';
import { installTimeZone } from '../lib/time-zone';
import { render } from '@solidjs/web';
import { applyTheme } from '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import SudoWindow from './sudo-window';

startHost(); // the Go desktop host: this window has a server and a token of its own
installTheme(null);
installTimeZone();
// Android's window doesn't share the main one's storage.
const scheme = new URLSearchParams(location.search).get('theme');
if (scheme === 'light' || scheme === 'dark') applyTheme(scheme);
render(() => <SudoWindow />, document.getElementById('app')!);
