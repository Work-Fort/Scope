import 'virtual:uno.css';
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import './global.css';
import { render } from 'solid-js/web';
import { installDesktopBridge } from './lib/desktop-bridge';
import { installTauriShims, tauriShimsReady } from './lib/mobile';
import { installHourCycle } from './lib/hour-cycle';
import { installNotificationsMuted } from './lib/notifications-muted';
import { installTimeZone } from './lib/time-zone';
import { installPinchTextZoom } from './lib/text-zoom';
import { installUpdateHandler } from './lib/updates';
import App from './app';

installTauriShims();
installDesktopBridge();
installHourCycle();
installNotificationsMuted();
installTimeZone();
installPinchTextZoom();
installUpdateHandler();

if (import.meta.env.DEV) import('@voidable/ui/dev');

// Render once the WebSocket proxy port is known so the first fort socket is rewritten.
void tauriShimsReady().then(() => {
  render(() => <App />, document.getElementById('app')!);
});
