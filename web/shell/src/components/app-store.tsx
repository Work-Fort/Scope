import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack, type Component } from 'solid-js';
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
  DEFAULT_CATALOG_URL,
  DEFAULT_HEALTH_PATH,
  appTags,
  compatibilityIssues,
  fetchCatalog,
  getCatalogUrl,
  isDelisted,
  isHttpUrl,
  setCatalogUrl,
  tagPopularity,
  type CatalogApp,
  type ParsedCatalog,
} from '../lib/app-catalog';
import { catalogInstalls, forgetCatalogInstall, recordCatalogInstall } from '../lib/catalog-installs';
import { SCOPE_VERSION, SHELL_LIBRARIES } from '../lib/version';
import { refreshServices, services } from '../stores/services';
import { hostedServices } from '../lib/hosted-services';
import { addToast } from '../stores/toasts';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import AppIcon, { GenericAppIcon } from './app-icon';
import AppDetailDialog from './app-detail-dialog';
import HostedServices from './hosted-services';
import CustomAppDialog, { type CustomAppInitial } from './custom-app-dialog';

type Tab = 'catalog' | 'installed' | 'hosted';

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

/** A card's first tags, and a `⋯` with all of them when there are more. */
const CardTags: Component<{ label: string; tags: string[] }> = (props) => {
  const Tag: Component<{ tag: string }> = (p) => <void-badge size="sm" variant="outline" data-app-tag>{p.tag}</void-badge>;
  return (
    <div class="app-store__tags" data-app-tags>
      <For each={props.tags.slice(0, CARD_TAGS)}>{(tag) => <Tag tag={tag} />}</For>
      <Show when={props.tags.length > CARD_TAGS}>
        <void-popover side="bottom" align="center">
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
 * The App Store (`/forts/:fort/apps`): the `catalog.json` v1 browser, the
 * fort's registered apps (Pylon `/api/admin/services`) and the custom app form.
 * A non-operator (403) gets the catalog read-only.
 */
const AppStore: Component = () => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [tab, setTab] = createSignal<Tab>('catalog');

  // --- Catalog ---
  const initialUrl = getCatalogUrl();
  const [catalogUrl, setCatalogUrlState] = createSignal(initialUrl);
  const [urlDraft, setUrlDraft] = createSignal(initialUrl);
  const [showSource, setShowSource] = createSignal(false);
  const [catalog, setCatalog] = createSignal<ParsedCatalog | null>(null);
  const [catalogError, setCatalogError] = createSignal('');
  const [catalogLoading, setCatalogLoading] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [category, setCategory] = createSignal('');
  const [detail, setDetail] = createSignal<CatalogApp | null>(null);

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
  // Solid applies signal writes on flush: callers pass the URL they just set.
  async function loadCatalog(url: string = catalogUrl()) {
    const request = ++catalogRequest;
    setCatalogLoading(true);
    setCatalogError('');
    try {
      const parsed = await fetchCatalog(url);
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

  const applyCatalogUrl = () => {
    const url = urlDraft().trim() || DEFAULT_CATALOG_URL;
    if (!isHttpUrl(url)) {
      setCatalogError('The catalog URL must start with https:// or http://.');
      return;
    }
    setCatalogUrl(url);
    setCatalogUrlState(url);
    setUrlDraft(url);
    void loadCatalog(url);
  };

  const resetCatalogUrl = () => {
    setCatalogUrl(DEFAULT_CATALOG_URL);
    setCatalogUrlState(DEFAULT_CATALOG_URL);
    setUrlDraft(DEFAULT_CATALOG_URL);
    void loadCatalog(DEFAULT_CATALOG_URL);
  };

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
    const install = installs().find((i) => i.service === rec.id && i.catalog === catalogUrl());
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

  // --- Deep links: `?q=<query>` pre-fills the search, `?install=<id>` opens the app,
  // `?hosted=[query]` the hosted services ("See all" in the 9-dot menu) ---
  const searchParam = (key: string) => new URLSearchParams(location.search).get(key)?.trim() ?? '';

  createEffect(
    () => searchParam('q'),
    (q) => {
      if (!q) return;
      setTab('catalog');
      setQuery(q);
    },
  );

  const hostedParam = () => new URLSearchParams(location.search).get('hosted');
  createEffect(hostedParam, (q) => { if (q !== null) setTab('hosted'); });

  createEffect(
    () => [searchParam('install'), catalog()] as const,
    ([id, parsed]) => {
      if (!id || !parsed) return;
      const app = parsed.catalog.apps.find((a) => a.id === id) ?? parsed.catalog.apps.find((a) => a.name === id);
      if (!app) return;
      setTab('catalog');
      setDetail(app);
    },
  );

  /** Closes the detail dialog and drops `?install=` so a refresh does not reopen it. */
  const closeDetail = () => {
    setDetail(null);
    const search = new URLSearchParams(location.search);
    if (!search.has('install')) return;
    search.delete('install');
    const rest = search.toString();
    navigate(`${location.pathname}${rest ? `?${rest}` : ''}`, { replace: true });
  };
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
    closeDetail();
    await afterChange();
    setTab('installed');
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
    closeDetail();
    addToast('success', `${record.label || record.name || 'App'} ${editing ? 'updated' : 'registered'}`);
    await afterChange();
    setTab('installed');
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
      source: { catalog: catalogUrl(), id: app.id, name: app.name },
      spec: {
        name: app.name,
        label: app.label,
        url,
        health_path: app.container.health_path === DEFAULT_HEALTH_PATH ? '' : app.container.health_path,
      },
    });
  };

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

  const tabs = voidOn('void-tabs', 'void-change', (e) => {
    if (e.target === e.currentTarget) setTab(e.detail.value as Tab);
  });

  return (
    <void-page width="full" class="app-store">
      <void-page-head flush>
        <h1>App Store</h1>
        <p>Browse WorkFort apps and manage the apps registered with {params.fort}.</p>
        <Show when={canManage()}>
          <void-actions>
            <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => setCustomApp({}))} data-action="add-custom">
              Add custom app
            </void-button>
          </void-actions>
        </Show>
      </void-page-head>

      <Show when={forbidden()}>
        <void-alert color="warning" class="app-store__banner" data-forbidden>
          <void-alert-title>Fort operator permission required to manage apps</void-alert-title>
          <void-alert-description>You can browse the catalog and generate deploy files. Ask a fort operator to register or remove apps.</void-alert-description>
        </void-alert>
      </Show>

      <void-tabs prop:value={tab()} ref={tabs}>
        <void-tabs-list>
          <void-tabs-trigger value="catalog">Catalog</void-tabs-trigger>
          <void-tabs-trigger value="installed">
            Installed
            <Show when={canManage() && installedCount() > 0}>
              <span class="app-store__count">{installedCount()}</span>
            </Show>
          </void-tabs-trigger>
          <void-tabs-trigger value="hosted">
            Hosted services
            <Show when={hostedServices().length > 0}>
              <span class="app-store__count">{hostedServices().length}</span>
            </Show>
          </void-tabs-trigger>
        </void-tabs-list>

        <void-tabs-content value="catalog">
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
            <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setShowSource((v) => !v))} data-action="catalog-source">
              Catalog source
            </void-button>
          </div>

          <Show when={showSource()}>
            <div class="app-store__source">
              <void-field label="Catalog URL">
                <void-input type="url" inputmode="url" autocapitalize="none" prop:value={urlDraft()} ref={voidOn('void-input', 'void-input', (e) => setUrlDraft(e.detail.value))} data-catalog-url />
                <void-field-helper>Fetched by this browser. Use your own catalog.json v1 to list private apps.</void-field-helper>
              </void-field>
              <div class="app-store__source-actions">
                <void-button size="sm" variant="filled" ref={voidOn('void-button', 'void-click', applyCatalogUrl)} data-action="catalog-url-save">Load</void-button>
                <void-button size="sm" variant="outline" prop:disabled={catalogUrl() === DEFAULT_CATALOG_URL} ref={voidOn('void-button', 'void-click', resetCatalogUrl)}>Use default</void-button>
              </div>
            </div>
          </Show>

          <Show when={catalogError()}>
            <void-alert color="error" class="app-store__banner" data-catalog-error>
              <void-alert-title>Could not load the catalog</void-alert-title>
              <void-alert-description>{catalogError()}</void-alert-description>
              <void-alert-actions>
                <void-button ref={voidOn('void-button', 'void-click', () => void loadCatalog())}>Retry</void-button>
              </void-alert-actions>
            </void-alert>
          </Show>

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
                      ? 'Register an app you run yourself with Add custom app, or point the App Store at another catalog.json.'
                      : 'Point the App Store at another catalog.json, or ask a fort operator to register an app.'}
                  </p>
                  <void-actions>
                    <Show when={canManage()}>
                      <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => setCustomApp({}))}>Add custom app</void-button>
                    </Show>
                    <void-button ref={voidOn('void-button', 'void-click', () => setShowSource(true))}>Change catalog</void-button>
                  </void-actions>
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
                            <AppIcon name={app.name} label={app.label} src={app.icon_url} size={52} />
                            <void-card-title>
                              <button type="button" onClick={() => setDetail(app)}>{app.label}</button>
                            </void-card-title>
                            <void-card-description>{app.tagline}</void-card-description>
                          </void-card-header>
                          <void-card-body>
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
                          </void-card-body>
                        </void-card>
                      );
                    }}
                  </For>
                </void-card-grid>
              </Show>
            </Show>
            <p class="app-store__source-note">
              Catalog: {catalogUrl()} · updated {formatHostDate(new Date(catalog()!.catalog.updated_at), { year: 'numeric', month: 'numeric', day: 'numeric' })}
            </p>
          </Show>
        </void-tabs-content>

        <void-tabs-content value="installed">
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
        </void-tabs-content>

        <void-tabs-content value="hosted">
          <Show when={tab() === 'hosted'}>
            <HostedServices query={hostedParam() ?? ''} />
          </Show>
        </void-tabs-content>
      </void-tabs>

      <Show when={detail()}>
        {(app) => (
          <AppDetailDialog
            fort={params.fort}
            app={app()}
            open={!customApp()}
            issues={compatibilityIssues(app(), currentVersions())}
            installed={installedNames().has(app().name)}
            canManage={canManage()}
            onClose={closeDetail}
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
            <void-code class="app-store__logs" data-logs>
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
    </void-page>
  );
};

export default AppStore;
