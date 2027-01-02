import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { useParams } from '@solidjs/router';
import { clearServiceBadges } from '../stores/service-badges';
import { handedness, toggleSidebar } from '../stores/theme';
import { closeNotificationPanel } from '../stores/notifications';
import {
  DESKTOP_OPEN_SETTINGS_EVENT,
  isNativeApp,
  isDesktopApp,
  listenHost,
  oidcLogout,
  stopAndroidNotifications,
  type OpenDeviceAccess,
} from '../lib/mobile';
import { browserSignOut, reloadSignedOut } from '../lib/browser-sign-in';
import { clearPreferencesSession } from '../lib/preferences';
import { onOpenSettingsRequest } from '../stores/settings-request';
import { clearFortLocation } from '../lib/last-location';
import AppLauncher from './app-launcher';
import DownloadIndicator from './download-indicator';
import NotificationBell from './notification-bell';
import SettingsDialog, { type SettingsTab } from './settings-dialog';
import { forceRefresh, hasUnsavedWork } from '../lib/force-refresh';
import { voidOn } from '../lib/void-events';
import MenuIcon from './menu-icon';
import LeaveFortDialog from './leave-fort-dialog';

const NavBar: Component<{
  hasSidebar?: boolean;
  /** The fort still loads: the menus have only what works without a session. */
  loading?: boolean;
}> = (props) => {
  const params = useParams<{ fort: string }>();

  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [settingsTab, setSettingsTab] = createSignal<SettingsTab>('general');
  const [settingsAccess, setSettingsAccess] = createSignal<OpenDeviceAccess | undefined>();
  function openSettings(tab: SettingsTab, access?: OpenDeviceAccess) {
    setSettingsTab(tab);
    setSettingsAccess(access);
    setSettingsOpen(true);
  }
  const [confirmRefreshOpen, setConfirmRefreshOpen] = createSignal(false);
  const [signOutFailed, setSignOutFailed] = createSignal(false);

  // "View update" on the update card opens Settings > About.
  onSettled(() => onOpenSettingsRequest((tab) => openSettings(tab)));

  // The tray menu's "Open Settings…" (desktop; the app shows the window first),
  // its "Update available…" item (payload "about"), and who can use a shared device.
  onSettled(() => {
    if (!isDesktopApp()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenHost<string | OpenDeviceAccess | null>(DESKTOP_OPEN_SETTINGS_EVENT, (to) => {
      if (to && typeof to === 'object') openSettings('sharing', to);
      else openSettings(to === 'about' ? 'about' : 'general');
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  });

  function handleForceRefresh() {
    if (hasUnsavedWork()) setConfirmRefreshOpen(true);
    else void forceRefresh();
  }

  async function handleLogout() {
    setSignOutFailed(false);
    let confirmed = true;
    if (!isNativeApp()) {
      try {
        confirmed = await browserSignOut(params.fort);
      } catch {
        setSignOutFailed(true);
        return;
      }
    }
    clearServiceBadges();
    clearPreferencesSession();
    if (isNativeApp()) {
      stopAndroidNotifications();
      await oidcLogout(params.fort).catch(() => {});
    } else {
      clearFortLocation(params.fort);
    }
    // Force sign-in on next load.
    reloadSignedOut(confirmed);
  }

  // One element for both sides: flipping Menu side moves it instead of making a
  // new one, so the open Settings dialog can still return focus to its button.
  const menu = (
    <void-dropdown-menu prop:align={handedness() === 'left' ? 'start' : 'end'}>
      <void-dropdown-menu-trigger>
        <void-button variant="ghost" aria-label="Menu">
          <MenuIcon />
        </void-button>
      </void-dropdown-menu-trigger>
      <void-dropdown-menu-content>
        <void-dropdown-menu-item value="settings" ref={voidOn('void-dropdown-menu-item', 'void-select', () => openSettings('general'))}>
          Settings…
        </void-dropdown-menu-item>
        <void-dropdown-menu-item value="about" ref={voidOn('void-dropdown-menu-item', 'void-select', () => openSettings('about'))}>
          About…
        </void-dropdown-menu-item>
        <Show when={!props.loading}>
          <void-dropdown-menu-item value="force-refresh" ref={voidOn('void-dropdown-menu-item', 'void-select', handleForceRefresh)}>
            Force refresh
          </void-dropdown-menu-item>
          <void-dropdown-menu-separator />
          <void-dropdown-menu-item value="logout" destructive ref={voidOn('void-dropdown-menu-item', 'void-select', () => void handleLogout())}>
            Sign out
          </void-dropdown-menu-item>
        </Show>
      </void-dropdown-menu-content>
    </void-dropdown-menu>
  );

  const bar = [
    <Show when={props.hasSidebar}>
      <void-button
        variant="ghost"
        class="shell-sidebar-toggle"
        aria-label="Toggle sidebar"
        ref={voidOn('void-button', 'void-click', () => { closeNotificationPanel(); toggleSidebar(); })}
      >
        <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <rect x="1" y="1" width="16" height="16" rx="2" />
          <line x1="7" y1="1" x2="7" y2="17" />
        </svg>
      </void-button>
    </Show>,
    <void-brand>
      <AppLauncher loading={props.loading} />
    </void-brand>,
    <void-spacer />,
    <DownloadIndicator />,
    <NotificationBell />,
  ];

  return (
    <void-nav-bar class="shell-nav">
      {handedness() === 'left' ? [menu, ...bar] : [...bar, menu]}

      {/* While the fort loads it is there only when open: its tabs ask the fort for things. */}
      <Show when={!props.loading || settingsOpen()}>
        <SettingsDialog open={settingsOpen()} initialTab={settingsTab()} access={settingsAccess()} onClose={() => setSettingsOpen(false)} />
      </Show>

      <Portal>
        <void-dialog
          size="sm"
          prop:open={confirmRefreshOpen()}
          ref={voidOn('void-dialog', 'void-close', () => setConfirmRefreshOpen(false))}
        >
          <void-dialog-title>Discard unsaved work?</void-dialog-title>
          <void-dialog-description>
            Refreshing reloads the shell and all services. Unsaved text or work in progress may be
            lost.
          </void-dialog-description>
          <void-dialog-actions>
            <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setConfirmRefreshOpen(false))}>
              Cancel
            </void-button>
            <void-button
              variant="filled"
              ref={voidOn('void-button', 'void-click', () => {
                setConfirmRefreshOpen(false);
                void forceRefresh();
              })}
            >
              Refresh
            </void-button>
          </void-dialog-actions>
        </void-dialog>
        <void-dialog
          size="sm"
          data-dialog="sign-out-failed"
          prop:open={signOutFailed()}
          ref={voidOn('void-dialog', 'void-close', () => setSignOutFailed(false))}
        >
          <void-dialog-title>Couldn't sign out</void-dialog-title>
          <void-dialog-description>
            You may still be signed in. Check your connection and try again.
          </void-dialog-description>
          <void-dialog-actions>
            <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setSignOutFailed(false))}>
              Close
            </void-button>
            <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => void handleLogout())}>
              Try again
            </void-button>
          </void-dialog-actions>
        </void-dialog>
        <LeaveFortDialog fort={params.fort} />
      </Portal>
    </void-nav-bar>
  );
};

export default NavBar;
