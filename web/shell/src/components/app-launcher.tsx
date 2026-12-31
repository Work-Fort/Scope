import { For, Show, createMemo, createSignal, onFlush, type Component } from 'solid-js';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import type { ServiceInfo } from '../lib/api';
import { closeNotificationPanel } from '../stores/notifications';
import { canOpen, findHosted, groupByProject, isHosted, loadProjectNames, matchesWords, openHosted, opensIn, projectName } from '../lib/hosted-services';
import { appServices as listApps, brandLabel, isAppPath } from '../lib/current-app';
import ExternalLinkIcon from './external-link-icon';
import FortButton, { FortInitial } from './fort-button';
import FortList from './fort-list';
import ServiceIcon from './service-icon';
import { FORT_STATE_TEXT, checkForts, fortLabel, fortState, forts, requestFort, unsavedWork } from '../lib/forts';
import { services } from '../stores/services';
import { closeSidebar } from '../stores/theme';
import { voidOn } from '../lib/void-events';
import { formatBadgeCount, serviceBadge, totalServiceBadges } from '../stores/service-badges';

/** Hosted services shown at once, searched or not: the menu never scrolls through hundreds. */
const HOSTED_SHOWN = 6;
/** App tiles shown at once; the search and the App Store have the rest. */
export const TILES_SHOWN = 24;
/** From more apps than this on, the menu has a search field. */
export const APP_SEARCH_MIN = 12;
/** Other forts that open right from the menu; the list has all of them. */
export const FORTS_SHOWN = 3;

const AppLauncher: Component = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ fort: string }>();
  const [open, setOpen] = createSignal(false);
  /** The list of forts is in place of the apps. */
  const [showForts, setShowForts] = createSignal(false);
  let fortRow: HTMLButtonElement | undefined;
  let menu: HTMLDivElement | undefined;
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
  const searchable = () => hosted().length > 0 || appServices().length > APP_SEARCH_MIN;
  const searching = () => searchable() && query().trim() !== '';
  const tiles = createMemo(() =>
    appServices().filter((s) => !isHosted(s) && (!searching() || matchesWords(query().trim(), [s.label, s.name]))));
  const otherForts = createMemo(() => forts().filter((f) => f.name !== params.fort).slice(0, FORTS_SHOWN));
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

  const isActive = (svc: ServiceInfo) => isAppPath(svc, location.pathname);

  const handleOpen = () => {
    setOpen(true);
    closeSidebar();
    closeNotificationPanel();
    if (hosted().length > 0) void loadProjectNames(params.fort);
    // Only the ones it shows.
    void checkForts(otherForts());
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

  const handleSelectFort = (fort: string) => {
    // The menu's own search field is nothing to lose.
    const unsaved = unsavedWork(menu);
    onFlush(() => setOpen(false));
    requestFort(fort, undefined, unsaved);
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

  const handleStorageClick = () => {
    onFlush(() => setOpen(false));
    if (!location.pathname.endsWith('/storage')) navigate(`/forts/${params.fort}/storage`);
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
        <div class="app-launcher__menu" ref={(el) => (menu = el)}>
        <Show when={!showForts()} fallback={<FortList current={params.fort} onBack={closeForts} onDone={() => setOpen(false)} />}>
        <FortButton fort={params.fort} ref={(el) => (fortRow = el)} onOpen={() => setShowForts(true)} />
        <Show when={otherForts().length > 0}>
          <div class="app-launcher__forts" role="group" aria-label="Forts">
            <For each={otherForts()} keyed={(f) => f.name}>
              {(f) => (
                <button type="button" class="app-launcher__other-fort" data-other-fort={f().name} onClick={() => handleSelectFort(f().name)}>
                  <FortInitial label={fortLabel(f().name)} />
                  <span class="app-launcher__other-fort-name" title={fortLabel(f().name)}>{fortLabel(f().name)}</span>
                  <span class={['fort-list__state', { 'fort-list__state--down': fortState(f().name) === 'unreachable' }]}>
                    {FORT_STATE_TEXT[fortState(f().name)]}
                  </span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="app-launcher__header">
          <span class="app-launcher__title">{brandLabel()} Apps</span>
          <Show when={appServices().length > 0}>
            <span class="app-launcher__count">
              {onlineCount()}/{appServices().length} online
            </span>
          </Show>
        </div>

        <Show when={searchable()}>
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

        <div class="app-launcher__body">
        <Show
          when={appServices().length > 0}
          fallback={<div class="app-launcher__empty">No apps available</div>}
        >
          <Show when={tiles().length > 0}>
          <div class="app-launcher__grid">
            <For each={tiles().slice(0, TILES_SHOWN)}>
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
                    <ServiceIcon service={svc} />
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
          </div>
          </Show>
          <Show when={tiles().length > TILES_SHOWN}>
            <void-button class="app-launcher__all" size="sm" variant="outline" data-action="apps-all" ref={voidOn('void-button', 'void-click', handleAppStoreClick)}>
              {`See all ${appServices().length - hosted().length} apps`}
            </void-button>
          </Show>
          <Show when={hosted().length === 0 && searching() && tiles().length === 0}>
            <div class="app-launcher__empty" aria-live="polite">No app or project matches</div>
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
              <Show when={searching() && found().length === 0 && tiles().length === 0}>
                <div class="app-launcher__empty" aria-live="polite">No app or project matches</div>
              </Show>
              <Show when={found().length > HOSTED_SHOWN}>
                <void-button class="app-launcher__all" size="sm" variant="outline" data-action="hosted-all" ref={voidOn('void-button', 'void-click', handleSeeAll)}>
                  {searching() ? `See all ${found().length} matches` : `See all ${found().length} hosted services`}
                </void-button>
              </Show>
            </div>
          </Show>
        </Show>

        </div>

        <div class="app-launcher__footer">
          <void-button size="sm" variant="outline" data-action="app-store" ref={voidOn('void-button', 'void-click', handleAppStoreClick)}>
            App Store · Manage apps
          </void-button>
          <void-button size="sm" variant="outline" data-action="storage" ref={voidOn('void-button', 'void-click', handleStorageClick)}>
            Storage
          </void-button>
          <void-button size="sm" variant="outline" data-action="status" ref={voidOn('void-button', 'void-click', handleStatusClick)}>
            Service status
          </void-button>
        </div>
        </Show>
        </div>
      </void-popover-content>
    </void-popover>
  );
};

export default AppLauncher;
