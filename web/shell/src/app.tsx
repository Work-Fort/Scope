import {
  type Component,
  Show,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  useContext,
} from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createRouter, useLocation, useNavigate, useParams } from '@solidjs/router';
import { services, startPolling, stopPolling, isLocalFort, isSetupMode, isAuthRequired, isSessionChecked, clearAuthRequired, clearSetupMode } from './stores/services';
import { fetchForts, type ServiceInfo } from './lib/api';
import { consumePendingRoute, peekPendingRoute } from './lib/mobile';
import { savedSubRoute, setLocationPersistenceEnabled } from './lib/last-location';
import { listenOpenRoute, navigateDeepLink } from './lib/deep-link';
import './stores/theme';
import ShellLayout from './components/shell-layout';
import CeremonyDialog from './components/ceremony-dialog';
import { openCeremony, restoreCeremony, suspendCeremony } from './stores/ceremony';
import ServiceMount from './components/service-mount';
import Unavailable from './components/unavailable';
import HostedNotice from './components/hosted-notice';
import FortPicker from './components/fort-picker';
import SetupForm from './components/setup-form';
import SetupNotice from './components/setup-notice';
import SignInForm from './components/sign-in-form';
import type { ServiceModule } from './lib/remotes';
import { isPlayBuild } from './lib/app-variant';
import { canOpen } from './lib/hosted-services';
import { REFUSAL_MESSAGES, uiRefusal } from './lib/page-trust';
import ServiceStatus from './components/service-status';
import AppStore from './components/app-store';
import Arcade from './components/arcade';
import ArcadeGame from './components/arcade-game';
import { arcadeService } from './lib/arcade';
import ProjectWizard from './projects/wizard';
import { BundlesPage, ServiceAccessPage } from './access/pages';
import Redirect from './components/redirect';
import type { SidebarMount } from './components/shell-layout';

// Context to pass sidebar setter from FortShell to ServicePage.
const FortShellContext = createContext<{
  setSidebarMount: (v: SidebarMount | undefined) => void;
}>({ setSidebarMount: () => {} });

const App: Component = () => {
  const Router = createRouter({
    explicitLinks: true,
    routes: [
      { path: '/', component: FortPicker },
      {
        path: '/forts/:fort',
        component: FortShell,
        children: [
          { path: '/status', component: ServiceStatus },
          { path: '/apps', component: AppStore },
          { path: '/arcade', component: ArcadePage },
          { path: '/arcade/:project/:app', component: ArcadeGamePage },
          { path: '/access/service/:service', component: ServiceAccessPage },
          { path: '/access/bundles', component: BundlesPage },
          { path: '/projects/new', component: ProjectWizard },
          { path: '/ceremonies/:id', component: CeremonyLink },
          { path: '/:service/*rest', component: ServicePage },
          { path: '/', component: FortIndex },
        ],
      },
    ],
  });
  return <Router />;
};

const FortShell: Component<{ children?: JSX.Element }> = (props) => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [sidebarMount, setSidebarMount] = createSignal<SidebarMount | undefined>();
  let pendingRouteConsumed = false;

  const openDeepLinkRoute = (rawRoute: string) => {
    navigateDeepLink(rawRoute, params.fort, location.pathname, navigate, location.search);
  };

  // Fetches the fort list each time, so a sign-in that just created a direct
  // OIDC session (Tauri) picks up the fort's info (pylon, direct) and theme.
  const pollFort = (fort: string) => {
    fetchForts().then((forts) => {
      const info = forts.find((f) => f.name === fort);
      startPolling(fort, info);
    }).catch(() => {
      startPolling(fort);
    });
  };

  createEffect(() => params.fort, (fort) => pollFort(fort));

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

  onSettled(() =>
    listenOpenRoute(
      () => ({ fort: params.fort, pathname: location.pathname, search: location.search }),
      navigate,
    ),
  );

  onCleanup(() => {
    setLocationPersistenceEnabled(false);
    suspendCeremony();
    stopPolling();
  });

  return (
    <FortShellContext value={{ setSidebarMount }}>
      <Show when={!isSetupMode()} fallback={
        isPlayBuild()
          ? <SetupNotice />
          : <SetupForm fort={params.fort} onComplete={() => { clearSetupMode(); clearAuthRequired(); pollFort(params.fort); }} />
      }>
        <Show when={isSessionChecked()} fallback={
          <div style="display:flex;align-items:center;justify-content:center;height:100vh;color:var(--void-color-text-secondary)">Loading…</div>
        }>
          <Show when={!isAuthRequired()} fallback={
            <SignInForm fort={params.fort} onComplete={() => { clearAuthRequired(); pollFort(params.fort); }} />
          }>
            <ShellLayout sidebar={sidebarMount()}>{props.children}</ShellLayout>
            <CeremonyDialog fort={params.fort} />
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
          fallback={
            <div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--void-color-text-secondary)">Loading…</div>
          }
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
              <ServiceMount name={service().name} label={service().label} connected={service().connected} onModule={handleModule} />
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

/** Arcade, or like a service that is gone, the fort's first app when the fort serves no games. */
const WithArcade: Component<{ children: JSX.Element }> = (props) => {
  const params = useParams<{ fort: string }>();
  return (
    <Show when={arcadeService()} fallback={
      <Show when={services().length > 0} fallback={
        <div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--void-color-text-secondary)">Loading…</div>
      }>
        <Redirect href={`/forts/${params.fort}`} />
      </Show>
    }>
      {props.children}
    </Show>
  );
};

const ArcadePage: Component = () => <WithArcade><Arcade /></WithArcade>;
const ArcadeGamePage: Component = () => <WithArcade><ArcadeGame /></WithArcade>;

/**
 * True when a saved sub-route still opens something: `/status`, `/apps`, `/access/…`, `/projects/new`,
 * `/arcade` on a fort that serves games, or an enabled service.
 */
export function isRestorableSubRoute(
  subRoute: string,
  enabledRoutes: readonly string[],
  hasArcade = false,
): boolean {
  const first = /^\/([^/?#]+)/.exec(subRoute)?.[1];
  if (!first) return false;
  if (first === 'status' || first === 'apps' || /^\/access\/(service\/[^/?#]+|bundles)(?=$|[?#])/.test(subRoute)) return true;
  if (/^\/projects\/new(?=$|[?#])/.test(subRoute)) return true;
  if (first === 'arcade' && hasArcade) return true;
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
    if (saved && isRestorableSubRoute(saved, enabled.map((s) => s.route), Boolean(arcadeService()))) {
      return `/forts/${params.fort}${saved}`;
    }
    // Start on one of the fort's own apps, not in some project's service.
    return `/forts/${params.fort}${(enabled.find((s) => !s.project_id) ?? enabled[0]).route}`;
  });

  return (
    <Show when={!pendingRoute}>
      <Show when={target()} fallback={<div class="shell-unavailable">No services available.</div>}>
        {(route) => <Redirect href={route()} />}
      </Show>
    </Show>
  );
};

export default App;
