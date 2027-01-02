import {
  type Component,
  Show,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
  useContext,
} from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createRouter, useLocation, useNavigate, useParams } from '@solidjs/router';
import { services, startPolling, stopPolling, isLocalFort, isSetupMode, isAuthRequired, isSessionChecked, clearAuthRequired, clearSetupMode } from './stores/services';
import type { ServiceInfo } from './lib/api';
import { fortInRoute, fortLabel, forts, loadForts, openFort, showFort } from './lib/forts';
import { addBanner, removeBanner } from './stores/banners';
import { UNENCRYPTED_TEXT, UNENCRYPTED_TITLE, fortUnencrypted } from './lib/unencrypted-fort';
import { consumePendingRoute, peekPendingRoute } from './lib/mobile';
import { watchAdvisories } from './lib/advisories';
import { savedSubRoute, setLocationPersistenceEnabled } from './lib/last-location';
import { shellStorageSignedIn } from './lib/shell-storage';
import { listenOpenRoute, navigateDeepLink } from './lib/deep-link';
import './stores/theme';
import ShellLayout from './components/shell-layout';
import CeremonyDialog from './components/ceremony-dialog';
import { openCeremony, restoreCeremony, suspendCeremony } from './stores/ceremony';
import ServiceMount from './components/service-mount';
import Unavailable from './components/unavailable';
import HostedNotice from './components/hosted-notice';
import FortBar from './components/fort-bar';
import FortDown from './components/fort-down';
import FortPicker from './components/fort-picker';
import { FortLoading } from './components/cloud-account-deletion';
import SetupForm from './components/setup-form';
import { FortNoticeSetup } from './components/fort-notices';
import { showsFortNotices } from './lib/fort-notices';
import SignInForm from './components/sign-in-form';
import UnsentDialog from './components/unsent-dialog';
import type { ServiceModule } from './lib/remotes';
import { canOpen } from './lib/hosted-services';
import { REFUSAL_MESSAGES, uiRefusal } from './lib/page-trust';
import ServiceStatus from './components/service-status';
import AppStore from './components/app-store';
import { BundlesPage, ServiceAccessPage } from './access/pages';
import { StoragePage } from './storage/page';
import Redirect from './components/redirect';
import type { SidebarMount } from './components/shell-layout';

// Context to pass sidebar setter from FortShell to ServicePage.
const FortShellContext = createContext<{
  setSidebarMount: (v: SidebarMount | undefined | ((current: SidebarMount | undefined) => SidebarMount | undefined)) => void;
}>({ setSidebarMount: () => {} });

const App: Component = () => {
  const Router = createRouter({
    explicitLinks: true,
    // The router would keep scroll positions in the browser's storage. Without it, the browser
    // restores the scroll position of the page by itself.
    scrollRestoration: false,
    routes: [
      { path: '/', component: FortPicker },
      {
        path: '/forts/:fort',
        component: FortShell,
        children: [
          { path: '/status', component: ServiceStatus },
          { path: '/storage', component: StoragePage },
          { path: '/apps/:app?', component: AppStore },
          { path: '/access/service/:service', component: ServiceAccessPage },
          { path: '/access/bundles', component: BundlesPage },
          { path: '/ceremonies/:id', component: CeremonyLink },
          { path: '/:service/*rest', component: ServicePage },
          { path: '/', component: FortIndex },
        ],
      },
    ],
  });
  return (
    <>
      <Router />
      <UnsentDialog />
    </>
  );
};

const FortShell: Component<{ children?: JSX.Element }> = (props) => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [sidebarMount, setSidebarMount] = createSignal<SidebarMount | undefined>();
  /** The fort whose first account was just made here, until its two opt-in questions are answered. */
  const [justSetUp, setJustSetUp] = createSignal('');
  let pendingRouteConsumed = false;

  const openDeepLinkRoute = (rawRoute: string) => {
    navigateDeepLink(rawRoute, params.fort, location.pathname, navigate, location.search);
  };

  /** The app has no such fort (any more), or could not change to it. */
  const [refused, setRefused] = createSignal('');
  let disposed = false;

  // Reads the fort list each time, so a sign-in that just created a direct
  // OIDC session (apps) picks up the fort's info (pylon, direct) and theme.
  const pollFort = async (fort: string) => {
    const left = () => disposed || params.fort !== fort;
    setRefused('');
    try {
      await showFort(fort);
    } catch (e) {
      if (!left()) setRefused(e instanceof Error ? e.message : String(e));
      return;
    }
    const list = await loadForts().catch(() => forts());
    if (!left()) startPolling(fort, list.find((f) => f.name === fort));
  };

  createEffect(() => params.fort, (fort) => void pollFort(fort));
  createEffect(() => fortLabel(params.fort), (name) => { document.title = `${name} - WorkFort`; });

  createEffect(
    () => fortUnencrypted(forts().find((f) => f.name === params.fort)),
    (unencrypted) => {
      if (unencrypted) addBanner('unencrypted-fort', 'warning', UNENCRYPTED_TITLE, UNENCRYPTED_TEXT, 'system');
      else removeBanner('unencrypted-fort');
    },
  );

  const shellReady = createMemo(
    () => isSessionChecked() && !isAuthRequired() && !isSetupMode() && services().length > 0,
  );
  // Record the location only once the fort is usable, so sign-in, setup and
  // boot redirects never overwrite the saved location before it is restored.
  createEffect(shellReady, (ready) => setLocationPersistenceEnabled(ready));
  createEffect(shellReady, (ready) => {
    if (!ready || pendingRouteConsumed) return;
    pendingRouteConsumed = true;
    const pending = consumePendingRoute();
    if (pending && pending.startsWith('/')) {
      openDeepLinkRoute(pending);
    }
    // Unless the link was to a ceremony itself.
    restoreCeremony(params.fort);
  });

  // Known problems of installed apps: also while the App Store is never opened.
  createEffect(() => (shellReady() ? params.fort : ''), (fort) => (fort ? untrack(() => watchAdvisories(fort)) : undefined));

  // A tapped notification of another fort: opened at once, as this one may never answer.
  onSettled(() => {
    const pending = peekPendingRoute();
    const other = pending ? fortInRoute(pending) : null;
    if (!other || other === params.fort) return;
    consumePendingRoute();
    openFort(other, pending);
  });

  onSettled(() =>
    listenOpenRoute(
      () => ({ fort: params.fort, pathname: location.pathname, search: location.search }),
      navigate,
    ),
  );

  onCleanup(() => {
    disposed = true;
    setLocationPersistenceEnabled(false);
    suspendCeremony();
    stopPolling();
  });

  return (
    <FortShellContext value={{ setSidebarMount }}>
      <Show when={!refused()} fallback={
        <>
          <FortBar fort={params.fort} onRetry={() => void pollFort(params.fort)} />
          <div class="shell-unavailable" data-fort-refused>
            <p>This device can't open {fortLabel(params.fort)}. {refused()}</p>
            <p>Choose another fort above.</p>
          </div>
        </>
      }>
        <Show when={justSetUp() !== params.fort} fallback={
          <div class="fort-notices-page">
            <FortBar fort={params.fort} onRetry={() => void pollFort(params.fort)} />
            <FortNoticeSetup fort={params.fort} onDone={() => setJustSetUp('')} />
          </div>
        }>
          <Show when={!isSetupMode()} fallback={
            <>
              <FortBar fort={params.fort} onRetry={() => void pollFort(params.fort)} />
              <SetupForm fort={params.fort} onComplete={async () => {
                // Not as another user's sign-in: the fort's first user has no settings yet, and a
                // new page would leave out the questions that come next.
                if (!(await shellStorageSignedIn())) return;
                if (showsFortNotices()) setJustSetUp(params.fort);
                clearSetupMode(); clearAuthRequired(); void pollFort(params.fort);
              }} />
            </>
          }>
            <Show when={isSessionChecked()} fallback={<div class="fort-loading-page"><FortBar fort={params.fort} onRetry={() => void pollFort(params.fort)} /><FortLoading fort={params.fort} /></div>}>
              <Show when={!isAuthRequired()} fallback={
                <>
                  <FortBar fort={params.fort} onRetry={() => void pollFort(params.fort)} />
                  <SignInForm fort={params.fort} onComplete={async () => {
                    if (!(await shellStorageSignedIn(true))) return;
                    clearAuthRequired(); void pollFort(params.fort);
                  }} />
                </>
              }>
                <ShellLayout sidebar={sidebarMount()}>{props.children}</ShellLayout>
                <CeremonyDialog fort={params.fort} />
              </Show>
            </Show>
          </Show>
        </Show>
      </Show>
    </FortShellContext>
  );
};

const ServicePage: Component = () => {
  const params = useParams<{ fort: string; service: string }>();
  const ctx = useContext(FortShellContext);

  onCleanup(() => {
    ctx.setSidebarMount(undefined);
  });

  const handleModule = (mod: ServiceModule | null) => {
    ctx.setSidebarMount(
      mod?.mountSidebar && mod?.unmountSidebar
        ? { mount: mod.mountSidebar.bind(mod), unmount: mod.unmountSidebar.bind(mod), service: params.service }
        : undefined,
    );
  };

  const refusal = (s: ServiceInfo) => uiRefusal(s, isLocalFort());
  // A project's service can't take over the route of one of the fort's apps.
  const svc = createMemo(() => {
    const matches = services().filter((s) => s.enabled && s.route === `/${params.service}`);
    return matches.find((s) => !refusal(s)) ?? matches[0];
  });

  return (
    <Show
      when={svc()}
      fallback={
        <Show
          when={services().length > 0}
          fallback={<FortDown fort={params.fort} />}
        >
          <Redirect href={`/forts/${params.fort}`} />
        </Show>
      }
    >
      {(service) => (
        <Show when={!canOpen(service())} fallback={<HostedNotice fort={params.fort} service={service()} />}>
          <Show when={service().ui} fallback={<Unavailable label={service().label} />}>
            <Show
              when={!refusal(service())}
              fallback={<Unavailable label={service().label} message={REFUSAL_MESSAGES[refusal(service()) ?? 'project']} />}
            >
              <ServiceMount
                name={service().name}
                label={service().label}
                connected={service().connected}
                route={service().route}
                icon={service().icon}
                onModule={handleModule}
                onSidebar={ctx.setSidebarMount}
              />
            </Show>
          </Show>
        </Show>
      )}
    </Show>
  );
};

/** The address of a hardware-key ceremony: shows it over the fort's usual page. */
const CeremonyLink: Component = () => {
  const params = useParams<{ fort: string; id: string }>();
  const [shown, setShown] = createSignal(false);
  onSettled(() => {
    openCeremony(params.fort, params.id);
    setShown(true);
  });
  return <Show when={shown()}><Redirect href={`/forts/${params.fort}`} /></Show>;
};

/**
 * True when a saved sub-route still opens something: `/status`, `/storage`, `/apps`, `/access/…`,
 * or an enabled service.
 */
export function isRestorableSubRoute(
  subRoute: string,
  enabledRoutes: readonly string[],
): boolean {
  const first = /^\/([^/?#]+)/.exec(subRoute)?.[1];
  if (!first) return false;
  if (first === 'status' || first === 'storage' || first === 'apps' || /^\/access\/(service\/[^/?#]+|bundles)(?=$|[?#])/.test(subRoute)) return true;
  return enabledRoutes.includes(`/${first}`);
}

const FortIndex: Component = () => {
  const params = useParams<{ fort: string }>();
  // A notification route (Android) wins over the saved location; FortShell
  // opens it once the shell is ready.
  const pendingRoute = peekPendingRoute();
  const target = createMemo(() => {
    const enabled = services().filter((s) => s.enabled);
    if (enabled.length === 0) return null;
    const saved = savedSubRoute(params.fort);
    if (saved && isRestorableSubRoute(saved, enabled.map((s) => s.route))) {
      return `/forts/${params.fort}${saved}`;
    }
    // Start on one of the fort's own apps, not in some project's service.
    return `/forts/${params.fort}${(enabled.find((s) => !s.project_id) ?? enabled[0]).route}`;
  });

  return (
    <Show when={!pendingRoute}>
      <Show when={target()} fallback={<FortDown fort={params.fort} otherwise="No services available." />}>
        {(route) => <Redirect href={route()} />}
      </Show>
    </Show>
  );
};

export default App;
