import { render } from '@solidjs/web';
import { installDesktopBridge } from './lib/desktop-bridge';
import { installTauriShims, tauriShimsReady } from './lib/mobile';
import { installSeal } from './lib/seal';
import { installHourCycle } from './lib/hour-cycle';
import { installTheme } from './stores/theme-knobs';
import { installNotificationsMuted } from './lib/notifications-muted';
import { installSoundBridge } from './lib/notification-sounds';
import { installTimeZone } from './lib/time-zone';
import { installEntityBridge } from './lib/entities';
import { installCommandBridge } from './lib/commands';
import { installCeremonyBridge } from './stores/ceremony';
import { fortName } from './stores/services';
import { installPreferencesBridge } from './lib/preferences';
import { installPinchTextZoom } from './lib/text-zoom';
import { installUpdateHandler } from './lib/updates';
import { startAppUpdates } from './stores/app-update';
import { startBinaryUpdates } from './stores/binary-update';
import { startDownloads } from './stores/downloads';
import { startLocalStackUpdates } from './stores/local-stack';
import { startSudoRequests } from './stores/sudo-requests';
import { installLocalAppBackend } from './lib/local-apps';
import { hydrateLastLocation, installLocationPersistence } from './lib/last-location';
import App from './app';

installTauriShims();
installSeal();
installDesktopBridge();
installHourCycle();
// The fort theme comes from Pylon later (null until then).
installTheme(null);
installNotificationsMuted();
installSoundBridge();
installTimeZone();
installEntityBridge();
installCommandBridge();
installPreferencesBridge();
installCeremonyBridge(fortName);
installPinchTextZoom();
installUpdateHandler();
startAppUpdates();
startBinaryUpdates();
startDownloads();
startLocalStackUpdates();
startSudoRequests();
installLocalAppBackend();
installLocationPersistence();

if (import.meta.env.DEV) import('@voidable/ui/dev');

// Render once the WebSocket proxy port is known so the first fort socket is
// rewritten, and once the saved last location is loaded so startup opens it
// directly (no flash of the first service).
void Promise.all([tauriShimsReady(), hydrateLastLocation()]).then(() => {
  render(() => <App />, document.getElementById('app')!);
});
