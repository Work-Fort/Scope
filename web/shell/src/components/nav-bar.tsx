import { For, Show, type Component } from 'solid-js';
import { useNavigate, useLocation, useParams } from '@solidjs/router';
import { services } from '../stores/services';
import { theme, toggleTheme, toggleHandedness, handedness, toggleSidebar, textScale, resetTextScale } from '../stores/theme';
import { closeNotificationPanel } from '../stores/notifications';
import { isTauri, oidcLogout, stopAndroidNotifications, hasNativeDictation } from '../lib/mobile';
import { cycleWhisperModel, dictationModel, dictationState, toggleDictation } from '../lib/dictation';
import AppLauncher from './app-launcher';
import NotificationBell from './notification-bell';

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
        <Show when={textScale() !== 1}>
          <void-dropdown-menu-item
            value="reset-text-scale"
            on:void-select={() => resetTextScale()}
          >
            Reset text size ({Math.round(textScale() * 100)}%)
          </void-dropdown-menu-item>
        </Show>
        <Show when={hasNativeDictation()}>
          <void-dropdown-menu-item
            value="whisper-model"
            keep-open
            on:void-select={() => cycleWhisperModel()}
          >
            Whisper model: {dictationModel()}
          </void-dropdown-menu-item>
        </Show>
        <void-dropdown-menu-separator />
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
    <void-nav-bar class="shell-nav">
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

      <void-brand>
        <AppLauncher />
      </void-brand>

      <void-nav-links class="shell-nav__tabs">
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
              <void-status-dot status={svc.connected ? 'online' : 'offline'} />
              {svc.label}
            </a>
          )}
        </For>
      </void-nav-links>

      <void-spacer />

      <span class="shell-nav-controls">
        <Show when={hasNativeDictation()}>
          <button
            type="button"
            class="dictation-btn"
            classList={{
              'dictation-btn--active': dictationState() === 'listening',
              'dictation-btn--busy':
                dictationState() === 'downloading' ||
                dictationState() === 'loading' ||
                dictationState() === 'transcribing',
            }}
            aria-label={
              dictationState() === 'listening'
                ? 'Stop dictation'
                : 'Start Whisper dictation'
            }
            aria-pressed={dictationState() === 'listening'}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => toggleDictation()}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="22" />
            </svg>
          </button>
        </Show>
        <NotificationBell />
      </span>

      <Show when={handedness() === 'right'}>
        {renderMenu('end')}
      </Show>
    </void-nav-bar>
  );
};

export default NavBar;
