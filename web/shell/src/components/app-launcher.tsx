import { For, Show, createMemo, createSignal, onFlush, type Component } from 'solid-js';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import type { ServiceInfo } from '../lib/api';
import { closeNotificationPanel } from '../stores/notifications';
import { arcadeService } from '../lib/arcade';
import { appServices as listApps, brandLabel, isAppPath } from '../lib/current-app';
import { GamepadIcon } from './app-icon';
import { closeSidebar } from '../stores/theme';
import { voidOn } from '../lib/void-events';
import { formatBadgeCount, serviceBadge, totalServiceBadges } from '../stores/service-badges';

function renderAppIcon(svc: ServiceInfo) {
  const key = `${svc.name} ${svc.route}`.toLowerCase();
  if (key.includes('chat') || key.includes('sharkfin')) {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
      </svg>
    );
  }
  if (key.includes('nexus') || key.includes('agent')) {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="5" r="2.5" />
        <circle cx="5.5" cy="18" r="2.5" />
        <circle cx="18.5" cy="18" r="2.5" />
        <line x1="10.7" y1="7.2" x2="6.8" y2="15.8" />
        <line x1="13.3" y1="7.2" x2="17.2" y2="15.8" />
        <line x1="8" y1="18" x2="16" y2="18" />
      </svg>
    );
  }
  if (key.includes('hive')) {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polygon points="12 2.5 20 7 20 17 12 21.5 4 17 4 7" />
        <circle cx="12" cy="12" r="2.2" />
      </svg>
    );
  }
  if (key.includes('combine')) {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-icon="combine">
        <line x1="6" y1="3" x2="6" y2="15" />
        <circle cx="18" cy="6" r="3" />
        <circle cx="6" cy="18" r="3" />
        <path d="M18 9a9 9 0 0 1-9 9" />
      </svg>
    );
  }
  if (key.includes('auth') || key.includes('passport')) {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </svg>
    );
  }
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  );
}

const AppLauncher: Component = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ fort: string }>();
  const [open, setOpen] = createSignal(false);

  const appServices = createMemo(() =>
    listApps().sort(
      (a, b) => ((a.display ?? 'nav') === 'nav' ? 0 : 1) - ((b.display ?? 'nav') === 'nav' ? 0 : 1),
    ),
  );

  const onlineCount = () => appServices().filter((s) => s.connected).length;

  // Open actions across the launcher's apps (separate from the bell's unread).
  const badgeTotal = () => totalServiceBadges(appServices().map((s) => s.name));
  const triggerLabel = () => {
    const total = badgeTotal();
    if (total <= 0) return 'Open app launcher';
    return `Open app launcher, ${total} open ${total === 1 ? 'action' : 'actions'}`;
  };

  const isActive = (svc: ServiceInfo) => isAppPath(svc, location.pathname);

  const handleOpen = () => {
    setOpen(true);
    closeSidebar();
    closeNotificationPanel();
  };

  const handleClose = () => {
    setOpen(false);
  };

  // onFlush: close the popover now instead of holding it with the navigation.
  const handleSelectApp = (svc: ServiceInfo) => {
    onFlush(() => setOpen(false));
    if (!isActive(svc)) {
      navigate(`/forts/${params.fort}${svc.route}`);
    }
  };

  const arcadePath = () => `/forts/${params.fort}/arcade`;
  const arcadeActive = () => location.pathname === arcadePath() || location.pathname.startsWith(`${arcadePath()}/`);
  const handleArcadeClick = () => {
    onFlush(() => setOpen(false));
    if (location.pathname !== arcadePath()) navigate(arcadePath());
  };

  const handleAppStoreClick = () => {
    onFlush(() => setOpen(false));
    if (!location.pathname.endsWith('/apps')) {
      navigate(`/forts/${params.fort}/apps`);
    }
  };

  const handleStatusClick = () => {
    onFlush(() => setOpen(false));
    if (!location.pathname.endsWith('/status')) {
      navigate(`/forts/${params.fort}/status`);
    }
  };

  return (
    <void-popover
      side="bottom"
      align="start"
      prop:open={open()}
      ref={[
        voidOn('void-popover', 'void-open', handleOpen),
        voidOn('void-popover', 'void-close', handleClose),
      ]}
    >
      <void-popover-trigger>
        <button
          type="button"
          class="app-launcher__trigger"
          aria-label={triggerLabel()}
        >
          <svg
            class="app-launcher__waffle"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <circle cx="3" cy="3" r="1.4" />
            <circle cx="8" cy="3" r="1.4" />
            <circle cx="13" cy="3" r="1.4" />
            <circle cx="3" cy="8" r="1.4" />
            <circle cx="8" cy="8" r="1.4" />
            <circle cx="13" cy="8" r="1.4" />
            <circle cx="3" cy="13" r="1.4" />
            <circle cx="8" cy="13" r="1.4" />
            <circle cx="13" cy="13" r="1.4" />
          </svg>
          <span class="shell-nav__brand">{brandLabel()}</span>
          <Show when={badgeTotal() > 0}>
            <span class="app-launcher__trigger-badge" aria-hidden="true" />
          </Show>
        </button>
      </void-popover-trigger>

      <void-popover-content class="app-launcher">
        <div class="app-launcher__header">
          <span class="app-launcher__title">{brandLabel()} Apps</span>
          <Show when={appServices().length > 0}>
            <span class="app-launcher__count">
              {onlineCount()}/{appServices().length} online
            </span>
          </Show>
        </div>

        <Show
          when={appServices().length > 0 || arcadeService()}
          fallback={<div class="app-launcher__empty">No apps available</div>}
        >
          <div class="app-launcher__grid">
            <For each={appServices()}>
              {(svc) => (
                <button
                  type="button"
                  class={['app-launcher__tile', { 'app-launcher__tile--active': isActive(svc) }]}
                  aria-current={isActive(svc) ? 'page' : undefined}
                  aria-label={
                    serviceBadge(svc.name) > 0
                      ? `${svc.label}, ${serviceBadge(svc.name)} open ${serviceBadge(svc.name) === 1 ? 'action' : 'actions'}`
                      : undefined
                  }
                  data-service={svc.name}
                  onClick={() => handleSelectApp(svc)}
                >
                  <span class="app-launcher__icon">
                    {renderAppIcon(svc)}
                    <span class="app-launcher__dot">
                      <void-status-dot status={svc.connected ? 'online' : 'offline'} />
                    </span>
                    <Show when={serviceBadge(svc.name) > 0}>
                      <span class="app-launcher__badge" aria-hidden="true">
                        {formatBadgeCount(serviceBadge(svc.name))}
                      </span>
                    </Show>
                  </span>
                  <span class="app-launcher__label">{svc.label}</span>
                </button>
              )}
            </For>
            {/* A page of the shell, not a service: shown when the fort serves web bundles. */}
            <Show when={arcadeService()}>
              <button
                type="button"
                class={['app-launcher__tile', { 'app-launcher__tile--active': arcadeActive() }]}
                aria-current={arcadeActive() ? 'page' : undefined}
                data-page="arcade"
                onClick={handleArcadeClick}
              >
                <span class="app-launcher__icon">
                  <GamepadIcon />
                </span>
                <span class="app-launcher__label">Arcade</span>
              </button>
            </Show>
          </div>
        </Show>

        <div class="app-launcher__footer">
          <button
            type="button"
            class="app-launcher__footer-btn"
            onClick={handleAppStoreClick}
            data-action="app-store"
          >
            <span>App Store · Manage apps</span>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 3.5 10.5 8 6 12.5" />
            </svg>
          </button>
          <button
            type="button"
            class="app-launcher__footer-btn"
            onClick={handleStatusClick}
          >
            <span>Service status</span>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 3.5 10.5 8 6 12.5" />
            </svg>
          </button>
        </div>
      </void-popover-content>
    </void-popover>
  );
};

export default AppLauncher;
