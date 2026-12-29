import { For, Show, createMemo, createSignal, onFlush, type Component } from 'solid-js';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import type { ServiceInfo } from '../lib/api';
import { closeNotificationPanel } from '../stores/notifications';
import { arcadeService } from '../lib/arcade';
import { canOpen, findHosted, groupByProject, isHosted, loadProjectNames, matchesWords, openHosted, opensIn, projectName } from '../lib/hosted-services';
import { appServices as listApps, brandLabel, isAppPath } from '../lib/current-app';
import { GamepadIcon } from './app-icon';
import ExternalLinkIcon from './external-link-icon';
import FortList from './fort-list';
import { fortLabel } from '../lib/forts';
import { services } from '../stores/services';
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

/** Hosted services shown at once, searched or not: the menu never scrolls through hundreds. */
const HOSTED_SHOWN = 6;

const AppLauncher: Component = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ fort: string }>();
  const [open, setOpen] = createSignal(false);
  /** The list of forts is in place of the apps. */
  const [showForts, setShowForts] = createSignal(false);
  let fortRow: HTMLButtonElement | undefined;
  const closeForts = () => {
    setShowForts(false);
    // Back where the user came from, once it is there again.
    requestAnimationFrame(() => fortRow?.focus());
  };

  const appServices = createMemo(() =>
    listApps().sort(
      (a, b) => ((a.display ?? 'nav') === 'nav' ? 0 : 1) - ((b.display ?? 'nav') === 'nav' ? 0 : 1),
    ),
  );

  // The fort's own apps are tiles; projects' hosted services are listed below.
  const hosted = createMemo(() => appServices().filter(isHosted));
  const [query, setQuery] = createSignal('');
  const searching = () => hosted().length > 0 && query().trim() !== '';
  const tiles = createMemo(() =>
    appServices().filter((s) => !isHosted(s) && (!searching() || matchesWords(query().trim(), [s.label, s.name]))));
  const showArcade = () => Boolean(arcadeService()) && (!searching() || matchesWords(query().trim(), ['Arcade']));
  const nameOf = (id: string) => projectName(params.fort, id);
  const found = createMemo(() => findHosted(hosted(), searching() ? query().trim() : '', nameOf));
  const groups = createMemo(() => groupByProject(found().slice(0, HOSTED_SHOWN), nameOf));

  const handleSeeAll = () => {
    const q = searching() ? encodeURIComponent(query().trim()) : '';
    onFlush(() => setOpen(false));
    navigate(`/forts/${params.fort}/apps?hosted=${q}`);
  };

  const onlineCount = () => appServices().filter((s) => s.connected).length;

  // Open actions across the launcher's apps (separate from the bell's unread).
  const badgeTotal = () => totalServiceBadges(appServices().map((s) => s.name));
  const triggerLabel = () => {
    const total = badgeTotal();
    if (total <= 0) return 'Open app launcher';
    return `Open app launcher, ${total} open ${total === 1 ? 'action' : 'actions'}`;
  };

  // Flow carries out the setup of a project, and Hive holds it.
  const canSetUpProjects = () => ['flow', 'hive'].every((name) => services().some((s) => s.enabled && s.name === name));

  const isActive = (svc: ServiceInfo) => isAppPath(svc, location.pathname);

  const handleOpen = () => {
    setOpen(true);
    closeSidebar();
    closeNotificationPanel();
    if (hosted().length > 0) void loadProjectNames(params.fort);
  };

  const handleClose = () => {
    setOpen(false);
    setShowForts(false);
    setQuery('');
  };

  // onFlush: close the popover now instead of holding it with the navigation.
  const handleSelectApp = (svc: ServiceInfo) => {
    onFlush(() => setOpen(false));
    if (!isActive(svc)) {
      navigate(`/forts/${params.fort}${svc.route}`);
    }
  };

  // A project's service opens outside WorkFort. Without a route from Pylon,
  // its page says that it isn't available.
  const handleSelectHosted = (svc: ServiceInfo) => {
    if (!canOpen(svc)) return handleSelectApp(svc);
    // First, while the click still counts for the browser.
    void openHosted(params.fort, svc);
    onFlush(() => setOpen(false));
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

  const handleNewProject = () => {
    onFlush(() => setOpen(false));
    if (!location.pathname.endsWith('/projects/new')) navigate(`/forts/${params.fort}/projects/new`);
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
        <Show when={!showForts()} fallback={<FortList current={params.fort} onBack={closeForts} onDone={() => setOpen(false)} />}>
        <button
          type="button"
          class="app-launcher__fort"
          data-action="forts"
          aria-label={`Fort: ${fortLabel(params.fort)}. Switch fort`}
          ref={(el) => (fortRow = el)}
          onClick={() => setShowForts(true)}
        >
          <span class="app-launcher__fort-kind">Fort</span>
          <span class="app-launcher__fort-name" title={fortLabel(params.fort)}>{fortLabel(params.fort)}</span>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 3.5 10.5 8 6 12.5" />
          </svg>
        </button>
        <div class="app-launcher__header">
          <span class="app-launcher__title">{brandLabel()} Apps</span>
          <Show when={appServices().length > 0}>
            <span class="app-launcher__count">
              {onlineCount()}/{appServices().length} online
            </span>
          </Show>
        </div>

        <Show when={hosted().length > 0}>
          <div class="app-launcher__search">
            <void-input
              type="search"
              size="sm"
              placeholder="Search apps and projects"
              aria-label="Search apps and hosted services by name or project"
              prop:value={query()}
              ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))}
            />
          </div>
        </Show>

        <Show
          when={appServices().length > 0 || arcadeService()}
          fallback={<div class="app-launcher__empty">No apps available</div>}
        >
          <Show when={tiles().length > 0 || showArcade()}>
          <div class="app-launcher__grid">
            <For each={tiles()}>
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
            <Show when={showArcade()}>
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
          <Show when={hosted().length > 0}>
            <div class="app-launcher__hosted" role="group" aria-label="Hosted services">
              <For each={groups()} keyed={(g) => g.id}>
                {(group) => (
                  <div class="app-launcher__project" role="group" aria-label={group().name} data-project={group().id}>
                    <div class="app-launcher__project-name" title={group().name}>{group().name}</div>
                    <For each={group().services} keyed={(s) => s.name}>
                      {(svc) => (
                        <button
                          type="button"
                          class={['app-launcher__row', { 'app-launcher__row--active': isActive(svc()) }]}
                          aria-current={isActive(svc()) ? 'page' : undefined}
                          data-service={svc().name}
                          aria-label={canOpen(svc()) ? `${svc().label}, opens in ${opensIn()}` : undefined}
                          onClick={() => handleSelectHosted(svc())}
                        >
                          <void-status-dot status={svc().connected ? 'online' : 'offline'} />
                          <span class="app-launcher__row-label">{svc().label}</span>
                          <Show when={canOpen(svc())}><ExternalLinkIcon /></Show>
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </For>
              <Show when={searching() && found().length === 0 && tiles().length === 0 && !showArcade()}>
                <div class="app-launcher__empty" aria-live="polite">No app or project matches</div>
              </Show>
              <Show when={found().length > HOSTED_SHOWN}>
                <button type="button" class="app-launcher__footer-btn" data-action="hosted-all" onClick={handleSeeAll}>
                  <span>{searching() ? `See all ${found().length} matches` : `See all ${found().length} hosted services`}</span>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="6 3.5 10.5 8 6 12.5" />
                  </svg>
                </button>
              </Show>
            </div>
          </Show>
        </Show>

        <div class="app-launcher__footer">
          <Show when={canSetUpProjects()}>
            <button type="button" class="app-launcher__footer-btn" onClick={handleNewProject} data-action="new-project">
              <span>New project</span>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="6 3.5 10.5 8 6 12.5" />
              </svg>
            </button>
          </Show>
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
        </Show>
      </void-popover-content>
    </void-popover>
  );
};

export default AppLauncher;
