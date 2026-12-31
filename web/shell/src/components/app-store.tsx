import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import {
  AdminApiError,
  deleteService,
  listAdminServices,
  registerService,
  updateService,
  type ServiceRecord,
} from '../lib/admin-services';
import { appLauncherBackend, type LocalAppState, type LocalAppStatus } from '../lib/app-deploy';
import {
  CatalogFetchError,
  DEFAULT_HEALTH_PATH,
  appTags,
  compatibilityIssues,
  fetchCatalog,
  getCatalogUrl,
  isDelisted,
  tagPopularity,
  type CatalogApp,
  type ParsedCatalog,
} from '../lib/app-catalog';
import { catalogInstalls, forgetCatalogInstall, recordCatalogInstall } from '../lib/catalog-installs';
import { SCOPE_VERSION, SHELL_LIBRARIES } from '../lib/version';
import { refreshServices, services } from '../stores/services';
import { hostedServices } from '../lib/hosted-services';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import AppIcon, { GenericAppIcon } from './app-icon';
import AppDetailPage, { AllAppsLink } from './app-detail-page';
import AppInstallDialog from './app-install-dialog';
import HostedServices from './hosted-services';
import CustomAppDialog, { type CustomAppInitial } from './custom-app-dialog';

type View = 'catalog' | 'installed' | 'hosted';

const currentVersions = () => ({ scope: SCOPE_VERSION, voidableUi: SHELL_LIBRARIES['@voidable/ui'] });

const STATE_VIEW: Record<LocalAppState, { label: string; color: 'success' | 'info' | 'warning' | 'error' | 'default' }> = {
  running: { label: 'Running', color: 'success' },
  starting: { label: 'Starting', color: 'info' },
  unhealthy: { label: 'Unhealthy', color: 'warning' },
  stopped: { label: 'Stopped', color: 'default' },
  missing: { label: 'No container', color: 'error' },
};

const errorText = (e: unknown, fallback: string) =>
  e instanceof AdminApiError || e instanceof Error ? e.message || fallback : fallback;

/** A Local WorkFort app pending uninstall, with its Pylon record if registered. */
interface PendingUninstall {
  name: string;
  label: string;
  record?: ServiceRecord;
}

/** How many tags a catalog card shows before the rest go behind its `⋯`. */
const CARD_TAGS = 2;

/** A card's first tags, and at the card's right edge a `⋯` with all of them when there are more. */
const CardTags: Component<{ label: string; tags: string[] }> = (props) => {
  const Tag: Component<{ tag: string }> = (p) => <void-badge size="sm" variant="outline" data-app-tag>{p.tag}</void-badge>;
  return (
    <div class="app-store__tags" data-app-tags>
      <For each={props.tags.slice(0, CARD_TAGS)}>{(tag) => <Tag tag={tag} />}</For>
      <Show when={props.tags.length > CARD_TAGS}>
        <void-popover side="bottom" align="end" class="app-store__more">
          <void-popover-trigger>
            <void-button size="sm" variant="outline" class="app-store__more-tags" aria-label={`All tags for ${props.label}`} data-action="all-tags">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="2" />
                <circle cx="12" cy="12" r="2" />
                <circle cx="19" cy="12" r="2" />
              </svg>
            </void-button>
          </void-popover-trigger>
          <void-popover-content class="app-store__tags-popover" data-all-tags>
            <div class="app-store__all-tags">
              <For each={props.tags}>{(tag) => <Tag tag={tag} />}</For>
            </div>
          </void-popover-content>
        </void-popover>
      </Show>
    </div>
  );
};

/**
 * The App Store (`/forts/:fort/apps`): the `catalog.json` v1 browser with a
 * page for each app (`/forts/:fort/apps/:app`, by its catalog ID), the fort's
 * registered apps (Pylon `/api/admin/services`) and the custom app form.
 * A non-operator (403) gets the catalog read-only.
 */
const AppStore: Component = () => {
  const params = useParams<{ fort: string; app?: string }>();
  const location = useLocation();
  const navigate = useNavigate();

  // --- Views: `?installed` and `?hosted=[query]` ("See all" in the 9-dot menu), else the catalog ---
  const search = createMemo(() => new URLSearchParams(location.search));
  const hostedParam = () => search().get('hosted');
  const view = (): View =>
    params.app ? 'catalog' : hostedParam() !== null ? 'hosted' : search().has('installed') ? 'installed' : 'catalog';
  const appPath = (app: CatalogApp) => `/forts/${params.fort}/apps/${encodeURIComponent(app.id)}`;
  const viewPath = (v: View) => `/forts/${params.fort}/apps${v === 'catalog' ? '' : `?${v}=`}`;
  const show = (v: View) => { if (view() !== v || params.app) navigate(viewPath(v)); };

  // --- Catalog ---
  const catalogUrl = getCatalogUrl();
  const [catalog, setCatalog] = createSignal<ParsedCatalog | null>(null);
  const [catalogError, setCatalogError] = createSignal('');
  const [catalogLoading, setCatalogLoading] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [category, setCategory] = createSignal('');

  // --- Installed ---
  const [records, setRecords] = createSignal<ServiceRecord[]>([]);
  const [recordsLoaded, setRecordsLoaded] = createSignal(false);
  const [recordsError, setRecordsError] = createSignal('');
  const [forbidden, setForbidden] = createSignal(false);
  const [customApp, setCustomApp] = createSignal<CustomAppInitial | null>(null);
  const [pendingDelete, setPendingDelete] = createSignal<ServiceRecord | null>(null);
  const [deleting, setDeleting] = createSignal(false);

  /** The services this device registered from a catalog. */
  const [installs, setInstalls] = createSignal(catalogInstalls(untrack(() => params.fort)));

  const canManage = () => recordsLoaded() && !forbidden();

  // --- Local WorkFort containers (desktop app, Phase B) ---
  const localBackend = () => (canManage() ? appLauncherBackend(params.fort) : null);
  const [localApps, setLocalApps] = createSignal<LocalAppStatus[]>([]);
  const [localError, setLocalError] = createSignal('');
  const [busy, setBusy] = createSignal<string | null>(null);
  const [pendingUninstall, setPendingUninstall] = createSignal<PendingUninstall | null>(null);
  const [removeData, setRemoveData] = createSignal(false);
  const [uninstalling, setUninstalling] = createSignal(false);
  const [logs, setLogs] = createSignal<{ name: string; label: string; text: string; loading: boolean } | null>(null);
  const localByName = createMemo(() => new Map(localApps().map((a) => [a.name, a])));
  /** Local containers Pylon has no record of (a failed or partial install). */
  const unregisteredLocal = createMemo(() => {
    const names = new Set(records().map((r) => r.name));
    return localApps().filter((a) => !names.has(a.name));
  });
  const installedCount = () => records().length + unregisteredLocal().length;

  async function loadLocalApps() {
    const backend = appLauncherBackend(params.fort);
    if (!backend || forbidden()) return;
    try {
      setLocalApps(await backend.list());
      setLocalError('');
    } catch (e) {
      setLocalError(errorText(e, 'Could not read the Local WorkFort containers.'));
    }
  }

  let catalogRequest = 0;
  async function loadCatalog() {
    const request = ++catalogRequest;
    setCatalogLoading(true);
    setCatalogError('');
    try {
      const parsed = await fetchCatalog(catalogUrl);
      if (request === catalogRequest) setCatalog(parsed);
    } catch (e) {
      if (request !== catalogRequest) return;
      setCatalog(null);
      setCatalogError(e instanceof CatalogFetchError ? e.message : 'Could not load the catalog.');
    } finally {
      if (request === catalogRequest) setCatalogLoading(false);
    }
  }

  async function loadRecords() {
    setRecordsError('');
    try {
      setRecords(await listAdminServices(params.fort));
      setForbidden(false);
    } catch (e) {
      if (e instanceof AdminApiError && e.forbidden) {
        setForbidden(true);
        setRecords([]);
      } else {
        setRecordsError(e instanceof AdminApiError ? e.message : 'Could not reach the fort.');
      }
    } finally {
      setRecordsLoaded(true);
    }
  }

  onSettled(() => {
    void loadCatalog();
    void loadRecords().then(loadLocalApps);
  });

  const apps = () => catalog()?.catalog.apps ?? [];
  const categories = createMemo(() => [...new Set(apps().map((a) => a.category))].sort());
  const popularity = createMemo(() => tagPopularity(apps()));
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const cat = category();
    return apps().filter(
      (a) =>
        (!cat || a.category === cat) &&
        (!q || [a.label, a.name, a.tagline, a.description, a.author.name].some((s) => s.toLowerCase().includes(q))),
    );
  });

  // --- Delisted apps: only a catalog that loaded cleanly can tell ---
  const loadedCatalog = () => (catalogLoading() || catalogError() ? null : catalog());
  /** Every local container was installed from the catalog. */
  const localDelisted = (app: LocalAppStatus) => {
    const parsed = loadedCatalog();
    return !!parsed && isDelisted(parsed, { name: app.name });
  };
  /** A registered service counts only if it is known to come from the current catalog. */
  const recordDelisted = (rec: ServiceRecord) => {
    const parsed = loadedCatalog();
    const install = installs().find((i) => i.service === rec.id && i.catalog === catalogUrl);
    return !!parsed && !!install && isDelisted(parsed, install);
  };
  const delistedText = (rec: ServiceRecord | undefined, app: LocalAppStatus | undefined): string => {
    if (app) {
      if (!localDelisted(app)) return '';
      return app.state === 'running' || app.state === 'starting'
        ? 'No longer listed in the catalog. It is still running until you uninstall it.'
        : 'No longer listed in the catalog. Uninstall it if you no longer need it.';
    }
    return rec && recordDelisted(rec) ? 'No longer listed in the catalog. It stays registered until you remove it.' : '';
  };
  const installedNames = createMemo(() => new Set(records().map((r) => r.name).filter(Boolean)));

  // --- An app's page, and its setup window ---
  const findApp = (parsed: ParsedCatalog | null, id: string | undefined) =>
    id ? (parsed?.catalog.apps.find((a) => a.id === id) ?? parsed?.catalog.apps.find((a) => a.name === id)) : undefined;
  const detail = createMemo(() => findApp(catalog(), params.app));
  const [setupOpen, setSetupOpen] = createSignal(false);

  let main: HTMLDivElement | undefined;
  /** How far the catalog was scrolled when an app was opened from it. */
  let catalogScroll = 0;
  createEffect(
    () => params.app,
    (app, before) => {
      if (app === before) return;
      // Back and Forward leave the windows of the page they were opened on.
      setSetupOpen(false);
      setCustomApp(null);
      if (main) main.scrollTop = app ? 0 : catalogScroll;
    },
  );

  // --- Deep links: `?q=<query>` pre-fills the search, `?install=<id>` goes on to the app's page ---
  const searchParam = (key: string) => search().get(key)?.trim() ?? '';

  createEffect(
    () => searchParam('q'),
    (q) => {
      if (q) setQuery(q);
    },
  );

  createEffect(
    () => findApp(catalog(), searchParam('install')),
    (app) => {
      if (app) navigate(appPath(app), { replace: true });
    },
  );
  const connected = (name: string) => services().find((s) => s.name === name)?.connected;

  // --- Mutations ---

  async function afterChange() {
    await Promise.all([loadRecords(), refreshServices(params.fort).catch(() => {}), loadLocalApps()]);
  }

  /** Local WorkFort: registers (or re-points) the installed container with Pylon. */
  async function installedLocally(app: CatalogApp, url: string) {
    const spec = {
      name: app.name,
      label: app.label,
      url,
      health_path: app.container.health_path === DEFAULT_HEALTH_PATH ? '' : app.container.health_path,
    };
    const existing = records().find((r) => r.name === app.name);
    if (existing) await updateService(params.fort, existing.id, { ...existing, ...spec });
    else await registerService(params.fort, spec);
    addToast('success', `${app.label} installed on Local WorkFort`);
    setSetupOpen(false);
    await afterChange();
    show('installed');
  }

  async function lifecycle(name: string, action: 'start' | 'stop') {
    const backend = localBackend();
    if (!backend) return;
    setBusy(name);
    try {
      await backend[action](name);
      await loadLocalApps();
      await refreshServices(params.fort).catch(() => {});
    } catch (e) {
      addToast('error', errorText(e, `Could not ${action} ${name}`));
    } finally {
      setBusy(null);
    }
  }

  async function openLogs(name: string, label: string) {
    const backend = localBackend();
    if (!backend) return;
    setLogs({ name, label, text: '', loading: true });
    try {
      const text = await backend.logs(name, 500);
      setLogs((cur) => (cur?.name === name ? { ...cur, text, loading: false } : cur));
    } catch (e) {
      setLogs((cur) => (cur?.name === name ? { ...cur, text: errorText(e, 'Could not read the logs'), loading: false } : cur));
    }
  }

  async function confirmUninstall() {
    const pending = pendingUninstall();
    const backend = localBackend();
    if (!pending || !backend) return;
    setUninstalling(true);
    try {
      if (pending.record) {
        try {
          await deleteService(params.fort, pending.record.id);
        } catch (e) {
          if (!(e instanceof AdminApiError && e.status === 404)) throw e;
        }
        setInstalls(forgetCatalogInstall(params.fort, pending.record.id));
      }
      await backend.uninstall(pending.name, removeData());
      addToast('success', `${pending.label} uninstalled`);
      setPendingUninstall(null);
      await afterChange();
    } catch (e) {
      addToast('error', errorText(e, `Could not uninstall ${pending.label}`));
    } finally {
      setUninstalling(false);
    }
  }

  const askUninstall = (name: string, label: string, record?: ServiceRecord) => {
    setRemoveData(false);
    setPendingUninstall({ name, label, record });
  };

  async function handleSaved(record: ServiceRecord) {
    const editing = !!customApp()?.record;
    const source = customApp()?.source;
    if (source) setInstalls(recordCatalogInstall(params.fort, { ...source, service: record.id }));
    setCustomApp(null);
    setSetupOpen(false);
    addToast('success', `${record.label || record.name || 'App'} ${editing ? 'updated' : 'registered'}`);
    await afterChange();
    show('installed');
  }

  async function confirmDelete() {
    const rec = pendingDelete();
    if (!rec) return;
    setDeleting(true);
    try {
      await deleteService(params.fort, rec.id);
      setInstalls(forgetCatalogInstall(params.fort, rec.id));
      addToast('success', `${rec.label || rec.name} removed`);
      setPendingDelete(null);
      await afterChange();
    } catch (e) {
      addToast('error', e instanceof AdminApiError ? e.message : 'Could not remove the app');
    } finally {
      setDeleting(false);
    }
  }

  const registerFromCatalog = (app: CatalogApp, url: string) => {
    setCustomApp({
      source: { catalog: catalogUrl, id: app.id, name: app.name },
      spec: {
        name: app.name,
        label: app.label,
        url,
        health_path: app.container.health_path === DEFAULT_HEALTH_PATH ? '' : app.container.health_path,
      },
    });
  };

  /** A section in the sidebar (a row above the page on a phone). */
  const ViewLink: Component<{ view: View; label: string; count?: number; icon: JSX.Element }> = (p) => (
    <a href={viewPath(p.view)} aria-current={view() === p.view ? 'page' : undefined} data-view-link={p.view}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        {p.icon}
      </svg>
      {p.label}
      <Show when={p.count}>
        <span class="app-store__count">{p.count}</span>
      </Show>
    </a>
  );

  const CatalogError: Component = () => (
    <Show when={catalogError()}>
      <void-alert color="error" class="app-store__banner" data-catalog-error>
        <void-alert-title>Could not load the catalog</void-alert-title>
        <void-alert-description>{catalogError()}</void-alert-description>
        <void-alert-actions>
          <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => void loadCatalog())} data-action="catalog-retry">Retry</void-button>
        </void-alert-actions>
      </void-alert>
    </Show>
  );

  /** An installed app's name, with the badge of a delisted one. */
  const RowLabel: Component<{ label: string; delisted: boolean }> = (p) => (
    <span class="app-store__row-label">
      {p.label}
      <Show when={p.delisted}>
        <void-badge size="sm" color="warning" data-delisted>Delisted</void-badge>
      </Show>
    </span>
  );
  const DelistedNote: Component<{ text: string }> = (p) => (
    <Show when={p.text}>
      <span data-void-type="caption" class="app-store__row-delisted" data-delisted-note>{p.text}</span>
    </Show>
  );

  /** Container status and Start / Stop / Logs / Uninstall of a Local WorkFort app. */
  const LocalControls: Component<{ app: LocalAppStatus; label: string; record?: ServiceRecord }> = (p) => {
    const view = () => STATE_VIEW[p.app.state] ?? STATE_VIEW.stopped;
    const up = () => p.app.state === 'running' || p.app.state === 'starting' || p.app.state === 'unhealthy';
    const disabled = () => busy() === p.app.name;
    return (
      <>
        <void-state color={view().color} title={p.app.detail || undefined} data-local-state={p.app.state}>{view().label}</void-state>
        <Show
          when={up()}
          fallback={
            <void-button size="sm" variant="ghost" prop:disabled={disabled() || p.app.state === 'missing'} ref={voidOn('void-button', 'void-click', () => void lifecycle(p.app.name, 'start'))} data-action="start">
              Start
            </void-button>
          }
        >
          <void-button size="sm" variant="ghost" prop:disabled={disabled()} ref={voidOn('void-button', 'void-click', () => void lifecycle(p.app.name, 'stop'))} data-action="stop">
            Stop
          </void-button>
        </Show>
        <void-button size="sm" variant="ghost" prop:disabled={p.app.state === 'missing'} ref={voidOn('void-button', 'void-click', () => void openLogs(p.app.name, p.label))} data-action="logs">
          Logs
        </void-button>
        <void-button size="sm" variant="ghost" color="error" prop:disabled={disabled()} ref={voidOn('void-button', 'void-click', () => askUninstall(p.app.name, p.label, p.record))} data-action="uninstall">
          Uninstall
        </void-button>
      </>
    );
  };

  return (
    <void-shell nav="side" class="app-store">
      <void-sidebar aria-label="App Store">
        <void-nav-links>
          <ViewLink view="catalog" label="Catalog" icon={<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>} />
          <ViewLink view="installed" label="Installed" count={canManage() ? installedCount() : 0} icon={<><circle cx="12" cy="12" r="9" /><path d="m8.5 12.2 2.4 2.4 4.6-5" /></>} />
          <ViewLink view="hosted" label="Hosted services" count={hostedServices().length} icon={<><rect x="3" y="4" width="18" height="7" rx="1.5" /><rect x="3" y="13" width="18" height="7" rx="1.5" /><path d="M7 7.5h.01M7 16.5h.01" /></>} />
        </void-nav-links>
      </void-sidebar>
      {/* Not <main>: the shell's own <main> is around the App Store. */}
      <div class="app-store__main" ref={(el) => { main = el; }}>
        <void-page width="full">
          <Show when={!params.app}>
            <void-page-head flush>
              <h1>App Store</h1>
              <p data-void-hide="narrow">Browse WorkFort apps and manage the apps registered with {params.fort}.</p>
              <Show when={canManage()}>
                <void-actions>
                  <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => setCustomApp({}))} data-action="add-custom">
                    Add custom app
                  </void-button>
                </void-actions>
              </Show>
            </void-page-head>

            <Show when={forbidden()}>
              <void-alert color="warning" data-forbidden>
                <void-alert-title>Fort operator permission required to manage apps</void-alert-title>
                <void-alert-description>You can browse the catalog and generate deploy files. Ask a fort operator to register or remove apps.</void-alert-description>
              </void-alert>
            </Show>
          </Show>

          <section aria-label="Catalog" hidden={view() !== 'catalog' || !!params.app} data-view="catalog">
            <CatalogError />

            <div class="app-store__toolbar">
              <void-input
                type="search"
                class="app-store__search"
                placeholder="Search apps"
                aria-label="Search apps"
                prop:value={query()}
                ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))}
                data-catalog-search
              />
              <void-select class="app-store__category">
                <select aria-label="Category" onChange={(e) => setCategory(e.currentTarget.value)} data-catalog-category>
                  <option value="">All categories</option>
                  <For each={categories()}>{(c) => <option value={c}>{c}</option>}</For>
                </select>
              </void-select>
            </div>

            <Show when={(catalog()?.warnings.length ?? 0) > 0}>
              <void-alert color="caution" class="app-store__banner" data-catalog-warnings>
                <void-alert-title>Some catalog entries were skipped</void-alert-title>
                <void-alert-description>
                  <ul class="app-store__warnings">
                    <For each={catalog()!.warnings}>{(w) => <li>{w}</li>}</For>
                  </ul>
                </void-alert-description>
              </void-alert>
            </Show>

            <Show when={catalogLoading() && !catalog()}>
              <div class="app-store__loading"><void-spinner label="Loading the catalog" /></div>
            </Show>

            <Show when={catalog()}>
              <Show
                when={apps().length > 0}
                fallback={
                  <void-empty bordered data-catalog-empty>
                    <GenericAppIcon size={32} />
                    <h3>No apps in this catalog yet</h3>
                    <p>
                      {canManage()
                        ? 'Register an app you run yourself with Add custom app.'
                        : 'Ask a fort operator to register an app.'}
                    </p>
                    <Show when={canManage()}>
                      <void-actions>
                        <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => setCustomApp({}))}>Add custom app</void-button>
                      </void-actions>
                    </Show>
                  </void-empty>
                }
              >
                <Show
                  when={filtered().length > 0}
                  fallback={
                    <void-empty size="sm">
                      <h3>No apps match</h3>
                      <p>Try another search or category.</p>
                    </void-empty>
                  }
                >
                  <void-card-grid class="app-store__grid">
                    <For each={filtered()}>
                      {(app) => {
                        const issues = () => compatibilityIssues(app, currentVersions());
                        return (
                          <void-card variant="bordered" data-catalog-app={app.name}>
                            <void-card-header>
                              <void-card-title>
                                <span class="app-store__card-head">
                                  <AppIcon name={app.name} label={app.label} src={app.icon_url} size={52} />
                                  <span class="app-store__card-name">
                                    <a link href={appPath(app)} onClick={() => { catalogScroll = main?.scrollTop ?? 0; }}>{app.label}</a>
                                  </span>
                                  <span class="app-store__card-tagline">{app.tagline}</span>
                                </span>
                              </void-card-title>
                            </void-card-header>
                            <void-card-body>
                              <div class="app-store__card-body">
                                <div class="app-store__meta">
                                  <span class="app-store__version" data-app-meta>v{app.version.replace(/^v/, '')} by {app.author.name}</span>
                                  <Show when={installedNames().has(app.name)}>
                                    <void-state color="success" data-app-installed>Installed</void-state>
                                  </Show>
                                  <Show when={issues().length > 0}>
                                    <void-state color="warning" data-compat>Upgrade required</void-state>
                                  </Show>
                                </div>
                                <CardTags label={app.label} tags={appTags(app, popularity())} />
                              </div>
                            </void-card-body>
                          </void-card>
                        );
                      }}
                    </For>
                  </void-card-grid>
                </Show>
              </Show>
            </Show>
          </section>

          <Show when={params.app}>
            <void-stack gap="group" class="app-page" data-view="app">
              <AllAppsLink href={viewPath('catalog')} />
              <CatalogError />
              <Show when={catalogLoading() && !catalog()}>
                <div class="app-store__loading"><void-spinner label="Loading the catalog" /></div>
              </Show>
              <Show when={catalog() && !detail()}>
                <void-empty bordered data-app-unknown>
                  <h3>App not found</h3>
                  <p>This app is not in the catalog.</p>
                </void-empty>
              </Show>
              <Show when={detail()}>
                {(app) => (
                  <AppDetailPage
                    app={app()}
                    tags={appTags(app(), popularity())}
                    issues={compatibilityIssues(app(), currentVersions())}
                    installed={installedNames().has(app().name)}
                    ready={recordsLoaded()}
                    onInstall={() => setSetupOpen(true)}
                  />
                )}
              </Show>
            </void-stack>
          </Show>

          <section aria-label="Installed" hidden={view() !== 'installed'} data-view="installed">
            <Show when={recordsError()}>
              <void-alert color="error" class="app-store__banner">
                <void-alert-description>{recordsError()}</void-alert-description>
                <void-alert-actions>
                  <void-button ref={voidOn('void-button', 'void-click', () => void loadRecords())}>Retry</void-button>
                </void-alert-actions>
              </void-alert>
            </Show>
            <Show
              when={canManage()}
              fallback={
                <Show when={forbidden()}>
                  <void-empty size="sm">
                    <h3>Managed by fort operators</h3>
                    <p>Registered apps appear in the app launcher once an operator adds them.</p>
                  </void-empty>
                </Show>
              }
            >
              <Show when={localError()}>
                <void-alert color="warning" class="app-store__banner" data-local-error>
                  <void-alert-description>{localError()}</void-alert-description>
                </void-alert>
              </Show>
              <Show
                when={installedCount() > 0}
                fallback={
                  <void-empty bordered data-installed-empty>
                    <h3>No apps registered</h3>
                    <p>Install one from the catalog or add a custom app.</p>
                  </void-empty>
                }
              >
                <void-rows class="app-store__installed">
                  <For each={records()} keyed={(r) => r.id}>
                    {(rec) => {
                      const local = () => localByName().get(rec().name ?? '');
                      const label = () => rec().label || rec().name || rec().id;
                      const delisted = () => delistedText(rec(), local());
                      return (
                        <void-row data-installed={rec().id}>
                          <void-row-text>
                            <RowLabel label={label()} delisted={!!delisted()} />
                            <span data-void-type="caption" class="app-store__row-meta">{[rec().name, rec().url].filter(Boolean).join(' · ')}</span>
                            <DelistedNote text={delisted()} />
                          </void-row-text>
                          <void-actions>
                            <Show
                              when={local()}
                              fallback={
                                <>
                                  <void-state color={connected(rec().name) ? 'success' : 'default'}>{connected(rec().name) ? 'Online' : 'Offline'}</void-state>
                                  <void-button size="sm" variant="ghost" ref={voidOn('void-button', 'void-click', () => setCustomApp({ record: rec() }))} data-action="edit">
                                    Edit
                                  </void-button>
                                  <void-button size="sm" variant="ghost" color="error" ref={voidOn('void-button', 'void-click', () => setPendingDelete(rec()))} data-action="delete">
                                    Remove
                                  </void-button>
                                </>
                              }
                            >
                              {(app) => <LocalControls app={app()} label={label()} record={rec()} />}
                            </Show>
                          </void-actions>
                        </void-row>
                      );
                    }}
                  </For>
                  <For each={unregisteredLocal()} keyed={(a) => a.name}>
                    {(app) => (
                      <void-row data-local-app={app().name}>
                        <void-row-text>
                          <RowLabel label={app().label || app().name} delisted={!!delistedText(undefined, app())} />
                          <span data-void-type="caption" class="app-store__row-meta">{app().name} · not registered with the fort</span>
                          <DelistedNote text={delistedText(undefined, app())} />
                        </void-row-text>
                        <void-actions>
                          <LocalControls app={app()} label={app().label || app().name} />
                        </void-actions>
                      </void-row>
                    )}
                  </For>
                </void-rows>
              </Show>
            </Show>
          </section>

          <Show when={view() === 'hosted'}>
            <section aria-label="Hosted services" data-view="hosted">
              <HostedServices query={hostedParam() ?? ''} />
            </section>
          </Show>
        </void-page>
      </div>

      <Show when={setupOpen() && detail()}>
        {(app) => (
          <AppInstallDialog
            fort={params.fort}
            app={app()}
            open={!customApp()}
            installed={installedNames().has(app().name)}
            canManage={canManage()}
            onClose={() => setSetupOpen(false)}
            onRegister={registerFromCatalog}
            onLocalInstalled={installedLocally}
          />
        )}
      </Show>

      <Show when={customApp()}>
        {(initial) => (
          <CustomAppDialog
            fort={params.fort}
            open
            initial={initial()}
            onClose={() => setCustomApp(null)}
            onSaved={handleSaved}
          />
        )}
      </Show>

      <void-dialog
        size="sm"
        prop:open={!!pendingDelete()}
        ref={voidOn('void-dialog', 'void-close', () => setPendingDelete(null))}
        data-delete-dialog
      >
        <void-dialog-title>Remove {pendingDelete()?.label || pendingDelete()?.name}?</void-dialog-title>
        <void-dialog-description>
          The app leaves this fort's launcher for everyone. Its container keeps running until you stop it.
        </void-dialog-description>
        <void-dialog-actions>
          <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setPendingDelete(null))}>Cancel</void-button>
          <void-button variant="filled" color="error" prop:disabled={deleting()} ref={voidOn('void-button', 'void-click', () => void confirmDelete())} data-action="confirm-delete">
            {deleting() ? 'Removing…' : 'Remove'}
          </void-button>
        </void-dialog-actions>
      </void-dialog>

      <void-dialog
        size="sm"
        prop:open={!!pendingUninstall()}
        ref={voidOn('void-dialog', 'void-close', () => !uninstalling() && setPendingUninstall(null))}
        data-uninstall-dialog
      >
        <void-dialog-title>Uninstall {pendingUninstall()?.label}?</void-dialog-title>
        <void-dialog-description>
          Removes the app from the launcher, deletes its container and the secrets stored for it on this computer.
        </void-dialog-description>
        <void-dialog-body>
          <void-switch
            block
            size="sm"
            prop:checked={removeData()}
            ref={voidOn('void-switch', 'void-change', (e) => setRemoveData(e.detail.checked))}
            data-remove-data
          >
            Also delete app data volumes
          </void-switch>
          <p class="app-detail__hint">
            {removeData() ? 'The app\'s data is deleted for good.' : 'Data volumes are kept for a later reinstall.'}
          </p>
        </void-dialog-body>
        <void-dialog-actions>
          <void-button variant="outline" prop:disabled={uninstalling()} ref={voidOn('void-button', 'void-click', () => setPendingUninstall(null))}>Cancel</void-button>
          <void-button variant="filled" color="error" prop:disabled={uninstalling()} ref={voidOn('void-button', 'void-click', () => void confirmUninstall())} data-action="confirm-uninstall">
            {uninstalling() ? 'Uninstalling…' : 'Uninstall'}
          </void-button>
        </void-dialog-actions>
      </void-dialog>

      <void-dialog
        size="lg"
        prop:open={!!logs()}
        ref={voidOn('void-dialog', 'void-close', () => setLogs(null))}
        data-logs-dialog
      >
        <void-dialog-title>{logs()?.label} logs</void-dialog-title>
        <void-dialog-description>The last 500 lines of the container output. Stored secrets are hidden.</void-dialog-description>
        <void-dialog-body>
          <Show when={!logs()?.loading} fallback={<div class="app-store__loading"><void-spinner label="Loading the logs" /></div>}>
            <void-code wrap data-logs>
              <void-code-title>{logs()?.name}</void-code-title>
              <void-code-copy><button type="button" /></void-code-copy>
              <pre><code>{logs()?.text || 'No output yet.'}</code></pre>
            </void-code>
          </Show>
        </void-dialog-body>
        <void-dialog-actions>
          <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => { const l = logs(); if (l) void openLogs(l.name, l.label); })} data-action="refresh-logs">Refresh</void-button>
          <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => setLogs(null))}>Close</void-button>
        </void-dialog-actions>
      </void-dialog>
    </void-shell>
  );
};

export default AppStore;
