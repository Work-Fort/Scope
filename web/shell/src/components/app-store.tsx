import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack, type Component } from 'solid-js';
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
  DEFAULT_HEALTH_PATH,
  appTags,
  compatibilityIssues,
  isDelisted,
  tagPopularity,
  type CatalogApp,
} from '../lib/app-catalog';
import {
  canManageCatalogSources,
  installedFrom,
  listCatalogSources,
  readSource,
  type CatalogSource,
  type ListedApp,
  type SourceCatalog,
} from '../lib/catalog-sources';
import { catalogInstalls, forgetCatalogInstall, recordCatalogInstall, type CatalogInstall } from '../lib/catalog-installs';
import { advisoryItem, fromSource, imageDigest, installedAdvisories, installsChanged, isWaived, pausedNow } from '../lib/advisories';
import { RESULT_TEXT, securityResult, weightOf } from '../lib/security-check';
import { SCOPE_VERSION, SHELL_LIBRARIES } from '../lib/version';
import { refreshServices, services } from '../stores/services';
import { hostedServices } from '../lib/hosted-services';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import { MenuAction, MoreActions } from '../access/parts';
import AppIcon, { GenericAppIcon } from './app-icon';
import AppDetailPage, { AllAppsLink } from './app-detail-page';
import AppInstallDialog from './app-install-dialog';
import HostedServices from './hosted-services';
import { InstalledProblem } from './security-check';
import AppSources, { SourceDialog } from './app-sources';
import CustomAppDialog, { type CustomAppInitial } from './custom-app-dialog';

type View = 'catalog' | 'installed' | 'hosted' | 'sources';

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

  // --- Views: `?installed`, `?sources` and `?hosted=[query]` ("See all" in the 9-dot menu), else the catalog ---
  const search = createMemo(() => new URLSearchParams(location.search));
  const hostedParam = () => search().get('hosted');
  const searchParam = (key: string) => search().get(key)?.trim() ?? '';
  /** False for a fort whose Pylon has no list of sources to change. */
  const [managed, setManaged] = createSignal(true);
  /** Pylon's own answer to who may change the sources, which the session's role doesn't tell; undefined until it is there. */
  const [mayChange, setMayChange] = createSignal<boolean | undefined>(undefined);
  const canChangeSources = () => managed() && mayChange() === true;
  const view = (): View => {
    if (params.app) return 'catalog';
    if (hostedParam() !== null) return 'hosted';
    if (search().has('installed')) return 'installed';
    return search().has('sources') && managed() && mayChange() !== false ? 'sources' : 'catalog';
  };
  const viewPath = (v: View) => `/forts/${params.fort}/apps${v === 'catalog' ? '' : `?${v}=`}`;
  const show = (v: View) => { if (view() !== v || params.app) navigate(viewPath(v)); };

  // --- Catalog ---
  /** The fort's sources with their catalogs; null until the fort has listed them. */
  const [catalogs, setCatalogs] = createSignal<SourceCatalog[] | null>(null);
  const [sourcesError, setSourcesError] = createSignal('');
  /** The source being edited, or null for a new one; undefined while the window is closed. */
  const [editing, setEditing] = createSignal<CatalogSource | null | undefined>(undefined);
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

  /** Changes with every load of the sources, so that an older one's answers are dropped. */
  let sourcesRequest = 0;
  async function readSources(request: number, sources: CatalogSource[]) {
    const ids = new Set(sources.map((s) => s.id));
    setCatalogs((cur) => (cur ?? []).map((c) => (ids.has(c.source.id) ? { source: c.source, apps: [] } : c)));
    // Each shows as soon as it is there: a slow source doesn't hold up the others.
    await Promise.all(
      sources.map(async (source) => {
        const read = await readSource(source);
        if (request === sourcesRequest) setCatalogs((cur) => (cur ?? []).map((c) => (c.source.id === source.id ? read : c)));
      }),
    );
  }
  const readAgain = (sources: CatalogSource[]) => void readSources(sourcesRequest, sources);

  async function loadSources() {
    const request = ++sourcesRequest;
    const fort = untrack(() => params.fort);
    setSourcesError('');
    try {
      const list = await listCatalogSources(fort);
      if (request !== sourcesRequest) return;
      setManaged(list.managed);
      if (list.managed) {
        void canManageCatalogSources(fort).then((may) => {
          if (request === sourcesRequest) setMayChange(may);
        });
      }
      setCatalogs(list.sources.map((source) => ({ source, apps: [] })));
      await readSources(request, list.sources);
    } catch (e) {
      if (request !== sourcesRequest) return;
      // Never another catalog instead: the fort decides which ones there are.
      setCatalogs(null);
      setSourcesError(errorText(e, 'Could not reach the fort.'));
    }
  }

  async function loadRecords() {
    const fort = untrack(() => params.fort);
    const current = () => untrack(() => params.fort) === fort;
    setRecordsError('');
    try {
      const list = await listAdminServices(fort);
      if (!current()) return;
      setRecords(list);
      setForbidden(false);
    } catch (e) {
      if (!current()) return;
      if (e instanceof AdminApiError && e.forbidden) {
        setForbidden(true);
        setRecords([]);
      } else {
        setRecordsError(e instanceof AdminApiError ? e.message : 'Could not reach the fort.');
      }
    } finally {
      if (current()) setRecordsLoaded(true);
    }
  }

  // Another fort has its own sources and apps: nothing of the last one stays.
  createEffect(
    () => params.fort,
    (fort) => {
      setCatalogs(null);
      setManaged(true);
      setMayChange(undefined);
      setSetup(null);
      setEditing(undefined);
      setRecords([]);
      setRecordsLoaded(false);
      setLocalApps([]);
      setInstalls(catalogInstalls(fort));
      void loadSources();
      void loadRecords().then(loadLocalApps);
    },
  );

  const listed = createMemo(() => (catalogs() ?? []).flatMap((c) => c.apps));
  const apps = createMemo(() => listed().map((l) => l.app));
  const failed = createMemo(() => (catalogs() ?? []).filter((c) => c.error !== undefined));
  const catalogsLoading = () => !sourcesError() && (catalogs() ?? [null]).some((c) => !c?.catalog && c?.error === undefined);
  const warnings = createMemo(() =>
    (catalogs() ?? []).flatMap((c) => (c.catalog?.warnings ?? []).map((w) => (catalogs()!.length > 1 ? `${c.source.name}: ${w}` : w))),
  );
  const categories = createMemo(() => [...new Set(apps().map((a) => a.category))].sort());
  const popularity = createMemo(() => tagPopularity(apps()));
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const cat = category();
    return listed().filter(
      ({ app: a }) =>
        (!cat || a.category === cat) &&
        (!q || [a.label, a.name, a.tagline, a.description, a.author.name].some((s) => s.toLowerCase().includes(q))),
    );
  });

  // --- Delisted apps: only a catalog that loaded cleanly can tell ---
  /** Local containers don't say which source they came from: all of them must have loaded, and none list it. */
  const localDelisted = (app: LocalAppStatus) => {
    const all = catalogs() ?? [];
    return all.length > 0 && all.every((c) => !!c.catalog && isDelisted(c.catalog, { name: app.name }));
  };
  /** A registered service counts only if it is known to come from one of the fort's sources. */
  const recordDelisted = (rec: ServiceRecord) => {
    const install = installs().find((i) => i.service === rec.id);
    const from = install && (catalogs() ?? []).find((c) => installedFrom(install, c.source));
    return !!install && !!from?.catalog && isDelisted(from.catalog, install);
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
  /** Whether an app is installed. The same app of two sources is only the one it was installed from, where that is known. */
  const isInstalled = ({ app, source }: ListedApp) => {
    const rec = records().find((r) => r.name === app.name);
    const install = rec && installs().find((i) => i.service === rec.id);
    if (!install || installedFrom(install, source)) return !!rec;
    return !listed().some((l) => l.app.name === app.name && installedFrom(install, l.source));
  };

  // --- Known security problems of what is installed ---
  createEffect(installs, () => untrack(() => installsChanged(params.fort)));
  const advisories = createMemo(() => installedAdvisories(params.fort));
  const installOf = (entry: ListedApp) => {
    const rec = records().find((r) => r.name === entry.app.name);
    return rec && installs().find((i) => i.service === rec.id && i.id === entry.app.id && fromSource(i, entry.source));
  };
  const sameVersion = ({ app }: ListedApp, install: CatalogInstall | undefined) =>
    !!app.entry_digest && install?.entry_digest === app.entry_digest;
  /** Serious problems of a release that is installed, not of the one that the catalog has now. */
  const seriousAdvisories = (service: string | undefined) =>
    service ? advisories().filter((a) => a.service === service && weightOf(a.severity) !== 'small') : [];
  /** What the page of `entry` has to add to the check of the listed version. */
  const otherProblems = (entry: ListedApp) => {
    const install = installOf(entry);
    const shown = sameVersion(entry, install) && ['problem', 'allowed'].includes(securityResult(entry.app.security_scan));
    return shown ? [] : seriousAdvisories(install?.service).map(advisoryItem);
  };
  /** An installed app that isn't in the catalog any more, for the page that its notice opens. */
  const delistedProblem = () => {
    const install = installs().find((i) => i.id === params.app && (!searchParam('source') || i.source_id === searchParam('source')));
    const items = seriousAdvisories(install?.service).map(advisoryItem);
    return install && items.length > 0 ? { label: install.label ?? install.name, items } : undefined;
  };
  const rowProblem = (rec: ServiceRecord): 'problem' | 'allowed' | undefined => {
    const install = installs().find((i) => i.service === rec.id);
    if (!install) return undefined;
    const known = seriousAdvisories(rec.id);
    if (known.some((a) => !isWaived(a))) return 'problem';
    const entry = listed().find((l) => l.app.id === install.id && fromSource(install, l.source));
    const result = entry && sameVersion(entry, install) ? securityResult(entry.app.security_scan) : undefined;
    if (result === 'problem') return 'problem';
    return known.length > 0 || result === 'allowed' ? 'allowed' : undefined;
  };
  /** The registered apps, those with a problem first. */
  const sortedRecords = createMemo(() => {
    const rank = { problem: 0, allowed: 1 };
    const order = (r: ServiceRecord) => { const p = rowProblem(r); return p ? rank[p] : 2; };
    return [...records()].sort((a, b) => order(a) - order(b));
  });

  // --- An app's page, and its setup window ---
  /** An app by its catalog ID, else by its name, in the source `from` or else the first that has it. */
  const findApp = (id: string | undefined, from: string) => {
    if (!id) return undefined;
    const all = from ? listed().filter((l) => l.source.id === from) : listed();
    return all.find((l) => l.app.id === id) ?? all.find((l) => l.app.name === id);
  };
  /** The page's address names the source only when an earlier one has the same app. */
  const appPath = (entry: ListedApp) => {
    const path = `/forts/${params.fort}/apps/${encodeURIComponent(entry.app.id)}`;
    return findApp(entry.app.id, '')?.source.id === entry.source.id ? path : `${path}?source=${encodeURIComponent(entry.source.id)}`;
  };
  const detail = createMemo(() => findApp(params.app, searchParam('source')));
  /** The app being set up: it stays the same one, of the same source, when the catalogs change. */
  const [setup, setSetup] = createSignal<ListedApp | null>(null);

  let main: HTMLDivElement | undefined;
  /** How far the catalog was scrolled when an app was opened from it. */
  let catalogScroll = 0;
  createEffect(
    () => params.app && `${params.app}?${searchParam('source')}`,
    (app, before) => {
      if (app === before) return;
      // Back and Forward leave the windows of the page they were opened on.
      setSetup(null);
      setCustomApp(null);
      if (main) main.scrollTop = app ? 0 : catalogScroll;
    },
  );

  // --- Deep links: `?q=<query>` pre-fills the search, `?install=<id>` goes on to the app's page (of `&source=<id>`) ---
  createEffect(
    () => searchParam('q'),
    (q) => {
      if (q) setQuery(q);
    },
  );

  createEffect(
    () => {
      const found = findApp(searchParam('install'), searchParam('source'));
      return found && appPath(found);
    },
    (path) => {
      if (path) navigate(path, { replace: true });
    },
  );
  const connected = (name: string) => services().find((s) => s.name === name)?.connected;

  // --- Mutations ---

  async function afterChange() {
    await Promise.all([loadRecords(), refreshServices(params.fort).catch(() => {}), loadLocalApps()]);
  }

  /** Registers a catalog app that runs at `url` with Pylon, or changes the address it has there. */
  async function registerRunning(app: CatalogApp, url: string): Promise<ServiceRecord> {
    const spec = {
      name: app.name,
      label: app.label,
      url,
      health_path: app.container.health_path === DEFAULT_HEALTH_PATH ? '' : app.container.health_path,
    };
    const existing = records().find((r) => r.name === app.name);
    return existing ? updateService(params.fort, existing.id, { ...existing, ...spec }) : registerService(params.fort, spec);
  }

  /** Keeps which app of which source was installed, and exactly which release of it. */
  function recordInstall(app: CatalogApp, record: ServiceRecord) {
    const source = untrack(setup)?.source;
    setInstalls(recordCatalogInstall(params.fort, {
      service: record.id,
      catalog: source?.url ?? '',
      id: app.id,
      name: app.name,
      source_id: source?.id,
      entry_digest: app.entry_digest,
      content_digest: imageDigest(app.container.image),
      label: app.label,
      icon_url: app.icon_url,
    }));
  }

  /** Asks the source whether new installs are paused now. If so, the page behind the window says it too. */
  async function isPaused({ app, source }: ListedApp): Promise<boolean> {
    const scan = await pausedNow(app, source);
    if (!scan) return false;
    setCatalogs((cur) => cur && cur.map((c) => (c.source.id !== source.id ? c : {
      ...c, apps: c.apps.map((l) => (l.app.id === app.id ? { ...l, app: { ...l.app, security_scan: scan } } : l)),
    })));
    return true;
  }

  async function installedLocally(app: CatalogApp, url: string) {
    recordInstall(app, await registerRunning(app, url));
    addToast('success', `${app.label} installed on Local WorkFort`);
    setSetup(null);
    await afterChange();
    show('installed');
  }

  async function addFromCatalog(app: CatalogApp, url: string) {
    recordInstall(app, await registerRunning(app, url));
    addToast('success', `${app.label} added to WorkFort`);
    setSetup(null);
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
    setCustomApp(null);
    setSetup(null);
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

  // --- On a phone the sections are a row that scrolls sideways: the current one stays in view ---
  // Voidable does this with `scroll-initial-target`, which WebKit doesn't have.
  let sections: HTMLElement | undefined;
  const revealSection = () => {
    // No return value: newer browsers give a promise, which an effect would take for its cleanup.
    sections?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  };
  /** Counts and web fonts that arrive later make the links wider, and Sources itself comes later. */
  const sectionSizes = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(revealSection);
  onCleanup(() => sectionSizes?.disconnect());
  createEffect(view, revealSection);

  /** A section in the sidebar (a row above the page on a phone). */
  const ViewLink: Component<{ view: View; label: string; count?: number; icon: JSX.Element }> = (p) => (
    <a href={viewPath(p.view)} ref={(el) => sectionSizes?.observe(el)} aria-current={view() === p.view ? 'page' : undefined} data-view-link={p.view}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        {p.icon}
      </svg>
      {p.label}
      <Show when={p.count}>
        <span class="app-store__count">{p.count}</span>
      </Show>
    </a>
  );

  /** The fort could not say what its sources are. */
  const SourcesError: Component = () => (
    <Show when={sourcesError()}>
      <void-alert color="error" class="app-store__banner" data-sources-error>
        <void-alert-title>Could not load the app sources</void-alert-title>
        <void-alert-description>{sourcesError()}</void-alert-description>
        <void-alert-actions>
          <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => void loadSources())} data-action="sources-retry">Retry</void-button>
        </void-alert-actions>
      </void-alert>
    </Show>
  );

  /** What the catalog could not show. */
  const CatalogError: Component = () => (
    <>
      <SourcesError />
      <Show when={failed().length > 0}>
        <void-alert color="error" class="app-store__banner" data-catalog-error>
          <void-alert-title>
            {failed().length === 1 ? `Could not load ${failed()[0]!.source.name}` : `Could not load ${failed().length} sources`}
          </void-alert-title>
          <void-alert-description>
            <Show when={failed().length > 1} fallback={failed()[0]?.error}>
              <ul class="app-store__warnings">
                <For each={failed()}>{(c) => <li>{c.source.name}: {c.error}</li>}</For>
              </ul>
            </Show>
          </void-alert-description>
          <void-alert-actions>
            <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => readAgain(failed().map((c) => c.source)))} data-action="catalog-retry">Retry</void-button>
            <Show when={canChangeSources()}>
              <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => show('sources'))} data-action="open-sources">Sources</void-button>
            </Show>
          </void-alert-actions>
        </void-alert>
      </Show>
    </>
  );

  /** An installed app's name, with the badges of one with a known problem and of a delisted one. */
  const RowLabel: Component<{ label: string; delisted: boolean; problem?: 'problem' | 'allowed' }> = (p) => (
    <span class="app-store__row-label">
      {p.label}
      <Show when={p.problem}>
        {(problem) => <void-badge size="sm" color={problem() === 'problem' ? 'error' : 'caution'} data-security-badge={problem()}>{RESULT_TEXT[problem()]}</void-badge>}
      </Show>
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

  /** Container status, Start / Stop, and a menu with Logs and Uninstall, of a Local WorkFort app. */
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
            <void-button size="sm" prop:disabled={disabled() || p.app.state === 'missing'} ref={voidOn('void-button', 'void-click', () => void lifecycle(p.app.name, 'start'))} data-action="start">
              Start
            </void-button>
          }
        >
          <void-button size="sm" prop:disabled={disabled()} ref={voidOn('void-button', 'void-click', () => void lifecycle(p.app.name, 'stop'))} data-action="stop">
            Stop
          </void-button>
        </Show>
        <MoreActions name={p.label}>
          <MenuAction value="logs" disabled={p.app.state === 'missing'} onSelect={() => void openLogs(p.app.name, p.label)}>Logs</MenuAction>
          <void-dropdown-menu-separator />
          <MenuAction value="uninstall" destructive disabled={disabled()} onSelect={() => askUninstall(p.app.name, p.label, p.record)}>Uninstall</MenuAction>
        </MoreActions>
      </>
    );
  };

  return (
    <void-shell nav="side" class="app-store">
      <void-sidebar aria-label="Apps">
        <void-nav-links ref={(el: HTMLElement) => { sections = el; }}>
          <ViewLink view="catalog" label="Catalog" icon={<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>} />
          <ViewLink view="installed" label="Installed" count={canManage() ? installedCount() : 0} icon={<><circle cx="12" cy="12" r="9" /><path d="m8.5 12.2 2.4 2.4 4.6-5" /></>} />
          <ViewLink view="hosted" label="Hosted services" count={hostedServices().length} icon={<><rect x="3" y="4" width="18" height="7" rx="1.5" /><rect x="3" y="13" width="18" height="7" rx="1.5" /><path d="M7 7.5h.01M7 16.5h.01" /></>} />
          <Show when={canChangeSources()}>
            <ViewLink view="sources" label="Sources" icon={<><path d="m12 3 9 5-9 5-9-5z" /><path d="m3 12 9 5 9-5" /><path d="m3 16 9 5 9-5" /></>} />
          </Show>
        </void-nav-links>
      </void-sidebar>
      {/* Not <main>: the shell's own <main> is around the App Store. */}
      <div class="app-store__main" ref={(el) => { main = el; }}>
        <void-page width="full">
          <Show when={!params.app}>
            <void-page-head flush>
              <h1>{view() === 'sources' ? 'Sources' : 'Apps'}</h1>
              <p data-void-hide="narrow">
                {view() === 'sources'
                  ? 'Where this Fort gets its apps. Only Fort admins can change this.'
                  : `Browse WorkFort apps and manage the apps registered with ${params.fort}.`}
              </p>
              <Show when={view() === 'sources' && canChangeSources()}>
                <void-actions>
                  <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => setEditing(null))} data-action="add-source">
                    Add source
                  </void-button>
                </void-actions>
              </Show>
              <Show when={view() !== 'sources' && canManage()}>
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

            <Show when={warnings().length > 0}>
              <void-alert color="caution" class="app-store__banner" data-catalog-warnings>
                <void-alert-title>Some catalog entries were skipped</void-alert-title>
                <void-alert-description>
                  <ul class="app-store__warnings">
                    <For each={warnings()}>{(w) => <li>{w}</li>}</For>
                  </ul>
                </void-alert-description>
              </void-alert>
            </Show>

            <Show when={catalogsLoading() && listed().length === 0}>
              <div class="app-store__loading"><void-spinner label="Loading the catalog" /></div>
            </Show>

            <Show when={catalogs()?.length === 0}>
              <void-empty bordered data-no-sources>
                <h3>No app sources</h3>
                <p>{canChangeSources() ? 'Add a source to get apps for this Fort.' : 'Ask a Fort admin to add a source.'}</p>
                <Show when={canChangeSources()}>
                  <void-actions>
                    <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => show('sources'))} data-action="open-sources">Sources</void-button>
                  </void-actions>
                </Show>
              </void-empty>
            </Show>

            <Show when={listed().length > 0 || (catalogs()?.length && !catalogsLoading() && failed().length === 0)}>
              <Show
                when={listed().length > 0}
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
                      {(entry) => {
                        const { app, source } = entry;
                        const issues = () => compatibilityIssues(app, currentVersions());
                        return (
                          <void-card variant="bordered" data-catalog-app={app.name} data-catalog-source={source.id}>
                            <void-card-header>
                              <void-card-title>
                                <span class="app-store__card-head">
                                  <AppIcon name={app.name} label={app.label} src={app.icon_url} size={52} />
                                  <span class="app-store__card-name">
                                    <a link href={appPath(entry)} onClick={() => { catalogScroll = main?.scrollTop ?? 0; }}>{app.label}</a>
                                  </span>
                                  <span class="app-store__card-tagline">{app.tagline}</span>
                                </span>
                              </void-card-title>
                            </void-card-header>
                            <void-card-body>
                              <div class="app-store__card-body">
                                <div class="app-store__meta">
                                  <span class="app-store__version" data-app-meta>v{app.version.replace(/^v/, '')} by {app.author.name}</span>
                                  <Show when={isInstalled(entry)}>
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
              <Show
                when={detail()}
                fallback={
                  <>
                    <CatalogError />
                    <Show when={catalogsLoading()}>
                      <div class="app-store__loading"><void-spinner label="Loading the catalog" /></div>
                    </Show>
                    <Show when={catalogs() && !catalogsLoading() && failed().length === 0}>
                      <Show
                        when={delistedProblem()}
                        fallback={
                          <void-empty bordered data-app-unknown>
                            <h3>App not found</h3>
                            <p>This app is not in the catalog.</p>
                          </void-empty>
                        }
                      >
                        {(problem) => <InstalledProblem label={problem().label} items={problem().items} />}
                      </Show>
                    </Show>
                  </>
                }
              >
                {(entry) => (
                  <AppDetailPage
                    app={entry().app}
                    source={entry().source.name}
                    tags={appTags(entry().app, popularity())}
                    issues={compatibilityIssues(entry().app, currentVersions())}
                    installed={isInstalled(entry())}
                    sameVersion={sameVersion(entry(), installOf(entry()))}
                    problems={otherProblems(entry())}
                    ready={recordsLoaded()}
                    onInstall={() => setSetup(entry())}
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
                  <For each={sortedRecords()} keyed={(r) => r.id}>
                    {(rec) => {
                      const local = () => localByName().get(rec().name ?? '');
                      const label = () => rec().label || rec().name || rec().id;
                      const delisted = () => delistedText(rec(), local());
                      return (
                        <void-row data-installed={rec().id}>
                          <void-row-text>
                            <RowLabel label={label()} delisted={!!delisted()} problem={rowProblem(rec())} />
                            <span data-void-type="caption" class="app-store__row-meta">{[rec().name, rec().url].filter(Boolean).join(' · ')}</span>
                            <Show when={rowProblem(rec())}>
                              <span data-void-type="caption" data-security-note>Nothing was removed, please take a look.</span>
                            </Show>
                            <DelistedNote text={delisted()} />
                          </void-row-text>
                          <void-actions>
                            <Show
                              when={local()}
                              fallback={
                                <>
                                  <void-state color={connected(rec().name) ? 'success' : 'default'}>{connected(rec().name) ? 'Online' : 'Offline'}</void-state>
                                  <MoreActions name={label()}>
                                    <MenuAction value="edit" onSelect={() => setCustomApp({ record: rec() })}>Edit</MenuAction>
                                    <void-dropdown-menu-separator />
                                    <MenuAction value="delete" destructive onSelect={() => setPendingDelete(rec())}>Remove</MenuAction>
                                  </MoreActions>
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

          <Show when={view() === 'sources'}>
            <section aria-label="Sources" data-view="sources">
              <SourcesError />
              <Show
                when={canChangeSources() && catalogs()}
                fallback={
                  <Show when={!sourcesError()}>
                    <div class="app-store__loading"><void-spinner label="Loading the sources" /></div>
                  </Show>
                }
              >
                {(list) => (
                  <AppSources
                    fort={params.fort}
                    catalogs={list()}
                    onEdit={setEditing}
                    onRefresh={(source) => readAgain([source])}
                    onChanged={() => void loadSources()}
                  />
                )}
              </Show>
            </section>
          </Show>
        </void-page>
      </div>

      <Show when={canChangeSources() && editing() !== undefined}>
        <SourceDialog
          fort={params.fort}
          source={editing() ?? undefined}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            void loadSources();
          }}
        />
      </Show>

      <Show when={setup()}>
        {(entry) => (
          <AppInstallDialog
            fort={params.fort}
            app={entry().app}
            source={entry().source.id}
            open
            installed={isInstalled(entry()) || localByName().has(entry().app.name)}
            canManage={canManage()}
            onClose={() => setSetup(null)}
            isPaused={() => isPaused(entry())}
            onAdd={addFromCatalog}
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
          <p class="app-store__subtitle">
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
