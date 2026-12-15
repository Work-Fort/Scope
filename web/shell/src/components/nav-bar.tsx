import { Show, createSignal, type Component } from 'solid-js';
import { Portal } from 'solid-js/web';
import { useLocation, useParams } from '@solidjs/router';
import { handedness, toggleSidebar } from '../stores/theme';
import { closeNotificationPanel } from '../stores/notifications';
import { isTauri, oidcLogout, stopAndroidNotifications } from '../lib/mobile';
import { pageLabel } from '../lib/current-app';
import AppLauncher from './app-launcher';
import NotificationBell from './notification-bell';
import SettingsDialog from './settings-dialog';
import { dragRegion } from '../lib/drag-region';
import { forceRefresh, hasUnsavedWork } from '../lib/force-refresh';

const NavBar: Component<{ hasSidebar?: boolean }> = (props) => {
  const location = useLocation();
  const params = useParams<{ fort: string }>();

  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [confirmRefreshOpen, setConfirmRefreshOpen] = createSignal(false);

  function handleForceRefresh() {
    if (hasUnsavedWork()) setConfirmRefreshOpen(true);
    else void forceRefresh();
  }

  async function handleLogout() {
    if (isTauri()) {
      stopAndroidNotifications();
      await oidcLogout(params.fort).catch(() => {});
    } else {
      // Clear the session cookie via the auth proxy.
      await fetch(`/forts/${params.fort}/api/auth/v1/sign-out`, { method: 'POST' }).catch(() => {});
    }
    // Force sign-in on next load.
    window.location.reload();
  }

  // One element for both sides: flipping Menu side moves it instead of making a
  // new one, so the open Settings dialog can still return focus to its button.
  const menu = (
    <void-dropdown-menu align={handedness() === 'left' ? 'start' : 'end'}>
      <void-dropdown-menu-trigger>
        <void-button variant="ghost" aria-label="Menu">
          <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <line x1="1" y1="4" x2="17" y2="4" />
            <line x1="1" y1="9" x2="17" y2="9" />
            <line x1="1" y1="14" x2="17" y2="14" />
          </svg>
        </void-button>
      </void-dropdown-menu-trigger>
      <void-dropdown-menu-content>
        <void-dropdown-menu-item value="settings" on:void-select={() => setSettingsOpen(true)}>
          Settings…
        </void-dropdown-menu-item>
        <void-dropdown-menu-item value="force-refresh" on:void-select={handleForceRefresh}>
          Force refresh
        </void-dropdown-menu-item>
        <void-dropdown-menu-separator />
        <void-dropdown-menu-item value="logout" destructive on:void-select={handleLogout}>
          Sign out
        </void-dropdown-menu-item>
      </void-dropdown-menu-content>
    </void-dropdown-menu>
  );

  const bar = [
    <Show when={props.hasSidebar}>
      <void-button
        variant="ghost"
        class="shell-sidebar-toggle"
        aria-label="Toggle sidebar"
        on:void-click={() => { closeNotificationPanel(); toggleSidebar(); }}
      >
        <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <rect x="1" y="1" width="16" height="16" rx="2" />
          <line x1="7" y1="1" x2="7" y2="17" />
        </svg>
      </void-button>
    </Show>,
    <AppLauncher />,
    <void-brand attr:data-tauri-drag-region={dragRegion}>{pageLabel(location.pathname)}</void-brand>,
    <void-spacer attr:data-tauri-drag-region={dragRegion} />,
    <NotificationBell />,
  ];

  return (
    <void-nav-bar class="shell-nav" attr:data-tauri-drag-region={dragRegion}>
      {handedness() === 'left' ? [menu, ...bar] : [...bar, menu]}

      <SettingsDialog open={settingsOpen()} onClose={() => setSettingsOpen(false)} />

      <Portal>
        <void-dialog
          size="sm"
          open={confirmRefreshOpen()}
          on:void-close={() => setConfirmRefreshOpen(false)}
        >
          <void-dialog-title>Discard unsaved work?</void-dialog-title>
          <void-dialog-description>
            Refreshing reloads the shell and all services. Unsaved text or work in progress may be
            lost.
          </void-dialog-description>
          <void-dialog-actions>
            <void-button variant="outline" on:void-click={() => setConfirmRefreshOpen(false)}>
              Cancel
            </void-button>
            <void-button
              variant="filled"
              on:void-click={() => {
                setConfirmRefreshOpen(false);
                void forceRefresh();
              }}
            >
              Refresh
            </void-button>
          </void-dialog-actions>
        </void-dialog>
      </Portal>
    </void-nav-bar>
  );
};

export default NavBar;
