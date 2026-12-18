import { For, Show, createMemo, createSignal, onSettled, type Component } from 'solid-js';
import { useParams } from '@solidjs/router';
import {
  AdminApiError,
  deleteService,
  listAdminServices,
  type ServiceRecord,
} from '../lib/admin-services';
import {
  CatalogFetchError,
  DEFAULT_CATALOG_URL,
  DEFAULT_HEALTH_PATH,
  compatibilityIssues,
  fetchCatalog,
  getCatalogUrl,
  isHttpUrl,
  setCatalogUrl,
  type CatalogApp,
  type ParsedCatalog,
} from '../lib/app-catalog';
import { SCOPE_VERSION, SHELL_LIBRARIES } from '../lib/version';
import { refreshServices, services } from '../stores/services';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import AppIcon, { GenericAppIcon } from './app-icon';
import AppDetailDialog from './app-detail-dialog';
import CustomAppDialog, { type CustomAppInitial } from './custom-app-dialog';

type Tab = 'catalog' | 'installed';

const currentVersions = () => ({ scope: SCOPE_VERSION, voidableUi: SHELL_LIBRARIES['@voidable/ui'] });

/**
 * The App Store (`/forts/:fort/apps`): the `catalog.json` v1 browser, the
 * fort's registered apps (Pylon `/api/admin/services`) and the custom app form.
 * A non-operator (403) gets the catalog read-only.
 */
const AppStore: Component = () => {
  const params = useParams<{ fort: string }>();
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

  const canManage = () => recordsLoaded() && !forbidden();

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
    void loadRecords();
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
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const cat = category();
    return apps().filter(
      (a) =>
        (!cat || a.category === cat) &&
        (!q || [a.label, a.name, a.tagline, a.description, a.author.name].some((s) => s.toLowerCase().includes(q))),
    );
  });
  const installedNames = createMemo(() => new Set(records().map((r) => r.name).filter(Boolean)));
  const connected = (name: string) => services().find((s) => s.name === name)?.connected;

  // --- Mutations ---

  async function afterChange() {
    await Promise.all([loadRecords(), refreshServices(params.fort).catch(() => {})]);
  }

  async function handleSaved(record: ServiceRecord) {
    const editing = !!customApp()?.record;
    setCustomApp(null);
    setDetail(null);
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
      spec: {
        name: app.name,
        label: app.label,
        url,
        health_path: app.container.health_path === DEFAULT_HEALTH_PATH ? '' : app.container.health_path,
      },
    });
  };

  const tabs = voidOn('void-tabs', 'void-change', (e) => {
    if (e.target === e.currentTarget) setTab(e.detail.value as Tab);
  });

  return (
    <div class="app-store">
      <header class="app-store__head">
        <div>
          <h2 class="app-store__title">App Store</h2>
          <p class="app-store__subtitle">Browse WorkFort apps and manage the apps registered with {params.fort}.</p>
        </div>
        <Show when={canManage()}>
          <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => setCustomApp({}))} data-action="add-custom">
            Add custom app
          </void-button>
        </Show>
      </header>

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
            <Show when={canManage() && records().length > 0}>
              <span class="app-store__count">{records().length}</span>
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
            <void-button variant="ghost" size="sm" ref={voidOn('void-button', 'void-click', () => setShowSource((v) => !v))} data-action="catalog-source">
              Catalog source
            </void-button>
          </div>

          <Show when={showSource()}>
            <div class="app-store__source">
              <void-field label="Catalog URL" helper="Fetched by this browser. Use your own catalog.json v1 to list private apps.">
                <void-input type="url" inputmode="url" autocapitalize="none" prop:value={urlDraft()} ref={voidOn('void-input', 'void-input', (e) => setUrlDraft(e.detail.value))} data-catalog-url />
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
                            <AppIcon src={app.icon_url} size={36} />
                            <void-card-title>
                              <button type="button" onClick={() => setDetail(app)}>{app.label}</button>
                            </void-card-title>
                            <void-card-description>{app.tagline}</void-card-description>
                          </void-card-header>
                          <void-card-body>
                            <div class="app-store__badges">
                              <void-badge size="sm" variant="outline">{app.category}</void-badge>
                              <void-badge size="sm" variant="outline">v{app.version}</void-badge>
                              <Show when={installedNames().has(app.name)}>
                                <void-badge size="sm" color="success">Installed</void-badge>
                              </Show>
                              <Show when={issues().length > 0}>
                                <void-badge size="sm" color="warning" data-compat>Upgrade required</void-badge>
                              </Show>
                            </div>
                            <p class="app-store__author">by {app.author.name}</p>
                          </void-card-body>
                        </void-card>
                      );
                    }}
                  </For>
                </void-card-grid>
              </Show>
            </Show>
            <p class="app-store__source-note">
              Catalog: {catalogUrl()} · updated {new Date(catalog()!.catalog.updated_at).toLocaleDateString()}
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
            <Show
              when={records().length > 0}
              fallback={
                <void-empty bordered data-installed-empty>
                  <h3>No apps registered</h3>
                  <p>Install one from the catalog or add a custom app.</p>
                </void-empty>
              }
            >
              <void-rows class="app-store__installed">
                <For each={records()} keyed={(r) => r.id}>
                  {(rec) => (
                    <void-row data-installed={rec().id}>
                      <void-row-text>
                        <span>{rec().label || rec().name || rec().id}</span>
                        <span data-void-type="caption" class="app-store__row-meta">{[rec().name, rec().url].filter(Boolean).join(' · ')}</span>
                      </void-row-text>
                      <void-actions>
                        <void-state color={connected(rec().name) ? 'success' : 'default'}>{connected(rec().name) ? 'Online' : 'Offline'}</void-state>
                        <void-button size="sm" variant="ghost" ref={voidOn('void-button', 'void-click', () => setCustomApp({ record: rec() }))} data-action="edit">
                          Edit
                        </void-button>
                        <void-button size="sm" variant="ghost" color="error" ref={voidOn('void-button', 'void-click', () => setPendingDelete(rec()))} data-action="delete">
                          Remove
                        </void-button>
                      </void-actions>
                    </void-row>
                  )}
                </For>
              </void-rows>
            </Show>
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
            onClose={() => setDetail(null)}
            onRegister={registerFromCatalog}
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
    </div>
  );
};

export default AppStore;
