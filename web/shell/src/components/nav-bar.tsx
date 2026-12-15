import { For, Show, createSignal, type Component } from 'solid-js';
import { Portal } from 'solid-js/web';
import { useNavigate, useLocation, useParams } from '@solidjs/router';
import { services } from '../stores/services';
import {
  MIN_TEXT_SCALE,
  MAX_TEXT_SCALE,
  TEXT_SCALE_STEP,
  theme,
  toggleTheme,
  toggleHandedness,
  handedness,
  toggleSidebar,
  textScale,
  stepTextScale,
  resetTextScale,
} from '../stores/theme';
import { closeNotificationPanel } from '../stores/notifications';
import { isTauri, oidcLogout, stopAndroidNotifications, hasNativeDictation } from '../lib/mobile';
import { cycleWhisperModel, dictationModel } from '../lib/dictation';
import { clockPreferenceLabel, cycleClockPreference } from '../lib/hour-cycle';
import AppLauncher from './app-launcher';
import NotificationBell from './notification-bell';
import { dragRegion } from '../lib/drag-region';
import { forceRefresh, hasUnsavedWork } from '../lib/force-refresh';

const NavBar: Component<{ hasSidebar?: boolean }> = (props) => {
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ fort: string }>();

  /** Services that show as tabs in the nav bar. */
  const navServices = () =>
    services().filter((s) => s.enabled && s.ui && (s.display ?? 'nav') === 'nav');

  /** Services that show as links in the overflow menu. */
  const menuServices = () =>
    services().filter((s) => s.enabled && s.ui && s.display === 'menu');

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

  const renderMenu = (align: 'start' | 'end') => (
    <void-dropdown-menu align={align}>
      <void-dropdown-menu-trigger>
        <void-button variant="ghost" aria-label="Menu">
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <line x1="2" y1="4.5" x2="16" y2="4.5" />
            <line x1="2" y1="9" x2="16" y2="9" />
            <line x1="2" y1="13.5" x2="16" y2="13.5" />
          </svg>
        </void-button>
      </void-dropdown-menu-trigger>
      <void-dropdown-menu-content>
        <For each={menuServices()}>
          {(svc) => (
            <void-dropdown-menu-item
              value={`service:${svc.name}`}
              on:void-select={() => navigate(`/forts/${params.fort}${svc.route}`)}
            >
              {svc.label}
            </void-dropdown-menu-item>
          )}
        </For>
        <Show when={menuServices().length > 0}>
          <void-dropdown-menu-separator />
        </Show>
        <void-dropdown-menu-item
          value="theme"
          keep-open
          on:void-select={() => toggleTheme()}
        >
          {theme() === 'dark' ? '☀ Light mode' : '☾ Dark mode'}
        </void-dropdown-menu-item>
        <void-dropdown-menu-item
          value="handedness"
          keep-open
          on:void-select={() => toggleHandedness()}
        >
          {handedness() === 'right' ? '← Left-handed' : '→ Right-handed'}
        </void-dropdown-menu-item>
        <void-dropdown-menu-item
          value="clock"
          keep-open
          on:void-select={() => cycleClockPreference()}
        >
          Clock: {clockPreferenceLabel()}
        </void-dropdown-menu-item>
        <void-dropdown-menu-item
          value="text-scale-up"
          keep-open
          disabled={textScale() >= MAX_TEXT_SCALE}
          on:void-select={() => stepTextScale(TEXT_SCALE_STEP)}
        >
          Text size +5% ({Math.round(textScale() * 100)}%)
        </void-dropdown-menu-item>
        <void-dropdown-menu-item
          value="text-scale-down"
          keep-open
          disabled={textScale() <= MIN_TEXT_SCALE}
          on:void-select={() => stepTextScale(-TEXT_SCALE_STEP)}
        >
          Text size -5%
        </void-dropdown-menu-item>
        <Show when={textScale() !== 1}>
          <void-dropdown-menu-item
            value="reset-text-scale"
            keep-open
            on:void-select={() => resetTextScale()}
          >
            Reset text size (100%)
          </void-dropdown-menu-item>
        </Show>
        <Show when={hasNativeDictation()}>
          <void-dropdown-menu-item
            value="whisper-model"
            keep-open
            on:void-select={() => cycleWhisperModel()}
          >
            Voice model: {dictationModel()}
          </void-dropdown-menu-item>
        </Show>
        <void-dropdown-menu-separator />
        <void-dropdown-menu-item value="force-refresh" on:void-select={handleForceRefresh}>
          Force refresh
        </void-dropdown-menu-item>
        <void-dropdown-menu-item
          value="status"
          on:void-select={() => navigate(`/forts/${params.fort}/status`)}
        >
          Service status
        </void-dropdown-menu-item>
        <void-dropdown-menu-item
          value="logout"
          destructive
          on:void-select={handleLogout}
        >
          Sign out
        </void-dropdown-menu-item>
      </void-dropdown-menu-content>
    </void-dropdown-menu>
  );

  return (
    <void-nav-bar class="shell-nav" data-tauri-drag-region={dragRegion}>
      <Show when={props.hasSidebar}>
        <button
          type="button"
          class="shell-sidebar-toggle"
          aria-label="Toggle sidebar"
          onClick={() => { closeNotificationPanel(); toggleSidebar(); }}
        >
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <rect x="1" y="1" width="16" height="16" rx="2" />
            <line x1="7" y1="1" x2="7" y2="17" />
          </svg>
        </button>
      </Show>

      <Show when={handedness() === 'left'}>
        {renderMenu('start')}
      </Show>

      <void-brand data-tauri-drag-region={dragRegion}>
        <AppLauncher />
      </void-brand>

      <void-nav-links class="shell-nav__tabs" data-tauri-drag-region={dragRegion}>
        <For each={navServices()}>
          {(svc) => (
            <a
              href={`/forts/${params.fort}${svc.route}`}
              aria-current={location.pathname.includes(svc.route) ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault();
                navigate(`/forts/${params.fort}${svc.route}`);
              }}
            >
              {svc.label}
            </a>
          )}
        </For>
      </void-nav-links>

      <void-spacer data-tauri-drag-region={dragRegion} />

      <span class="shell-nav-controls" data-tauri-drag-region={dragRegion}>
        <NotificationBell />
      </span>

      <Show when={handedness() === 'right'}>
        {renderMenu('end')}
      </Show>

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
