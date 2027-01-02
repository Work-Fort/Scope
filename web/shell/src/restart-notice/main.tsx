// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's notice before the Fort that manages this computer restarts it. It has its own page, not a route of
 * the shell: the Forts' services run in the shell, and must not get to answer for the user
 * (`go/scope/cmd/scope-desktop/thiscomputer.go`).
 */
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '../global.css';
import './restart-notice.css';
import { render } from '@solidjs/web';
import { startHost } from '../lib/host';
import { installHourCycle } from '../lib/hour-cycle';
import { applyTheme } from '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import { restartNoticeState } from './api';
import RestartNoticeWindow from './restart-notice';

startHost(); // this window has a server and a token of its own
installTheme(null);
installHourCycle();
void restartNoticeState().then(
  ({ theme, notice }) => {
    applyTheme(theme === 'light' ? 'light' : 'dark', false);
    if (notice) render(() => <RestartNoticeWindow notice={notice} />, document.getElementById('app')!);
  },
  (e: unknown) => console.error('restart notice:', e),
);
