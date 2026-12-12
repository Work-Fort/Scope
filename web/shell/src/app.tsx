import {
  type Component,
  Show,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  useContext,
} from 'solid-js';
import { Navigate, Route, Router, useLocation, useNavigate, useParams } from '@solidjs/router';
import { services, startPolling, stopPolling, isSetupMode, isAuthRequired, isSessionChecked, clearAuthRequired, clearSetupMode } from './stores/services';
import { fetchForts } from './lib/api';
import { consumePendingRoute } from './lib/mobile';
import { navigateDeepLink } from './lib/deep-link';
import './stores/theme';
import ShellLayout from './components/shell-layout';
import ServiceMount from './components/service-mount';
import Unavailable from './components/unavailable';
import FortPicker from './components/fort-picker';
import SetupForm from './components/setup-form';
import SignInForm from './components/sign-in-form';
import type { ServiceModule } from './lib/remotes';
import ServiceStatus from './components/service-status';
import type { SidebarMount } from './components/shell-layout';

// Context to pass sidebar setter from FortShell to ServicePage.
const FortShellContext = createContext<{
  setSidebarMount: (v: SidebarMount | undefined) => void;
}>({ setSidebarMount: () => {} });

const App: Component = () => {
  return (
    <Router explicitLinks>
      <Route path="/" component={FortPicker} />
      <Route path="/forts/:fort" component={FortShell}>
        <Route path="/status" component={ServiceStatus} />
        <Route path="/:service/*rest" component={ServicePage} />
        <Route path="/" component={FortIndex} />
      </Route>
    </Router>
  );
};

const FortShell: Component = (props: { children?: any }) => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [sidebarMount, setSidebarMount] = createSignal<SidebarMount | undefined>();
  let pendingRouteConsumed = false;

  const openDeepLinkRoute = (rawRoute: string) => {
    navigateDeepLink(rawRoute, params.fort, location.pathname, navigate);
  };

  createEffect(() => {
    const fort = params.fort;
    fetchForts().then((forts) => {
      const info = forts.find((f) => f.name === fort);
      startPolling(fort, info);
    }).catch(() => {
      startPolling(fort);
    });
  });

  createEffect(() => {
    if (
      !pendingRouteConsumed &&
      isSessionChecked() &&
      !isAuthRequired() &&
      !isSetupMode() &&
      services().length > 0
    ) {
      pendingRouteConsumed = true;
      const pending = consumePendingRoute();
      if (pending && pending.startsWith('/')) {
        openDeepLinkRoute(pending);
      }
    }
  });

  createEffect(() => {
    const handler = (ev: Event) => {
      const route = (ev as CustomEvent<string>).detail;
      if (route && route.startsWith('/')) {
        openDeepLinkRoute(route);
      }
    };
    window.addEventListener('workfort:open-route', handler);
    onCleanup(() => window.removeEventListener('workfort:open-route', handler));
  });

  onCleanup(() => stopPolling());

  return (
    <FortShellContext.Provider value={{ setSidebarMount }}>
      <Show when={!isSetupMode()} fallback={
        <SetupForm fort={params.fort} onComplete={() => { clearSetupMode(); clearAuthRequired(); startPolling(params.fort); }} />
      }>
        <Show when={isSessionChecked()} fallback={
          <div style="display:flex;align-items:center;justify-content:center;height:100vh;color:var(--void-color-text-secondary)">Loading…</div>
        }>
          <Show when={!isAuthRequired()} fallback={
            <SignInForm fort={params.fort} onComplete={() => { clearAuthRequired(); startPolling(params.fort); }} />
          }>
            <ShellLayout sidebar={sidebarMount()}>{props.children}</ShellLayout>
          </Show>
        </Show>
      </Show>
    </FortShellContext.Provider>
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
        ? { mount: mod.mountSidebar.bind(mod), unmount: mod.unmountSidebar.bind(mod) }
        : undefined,
    );
  };

  const svc = createMemo(() =>
    services().find((s) => s.enabled && s.route === `/${params.service}`),
  );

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
          <Navigate href={`/forts/${params.fort}`} />
        </Show>
      }
    >
      {(service) =>
        service().ui ? (
          <ServiceMount name={service().name} label={service().label} connected={service().connected} onModule={handleModule} />
        ) : (
          <Unavailable label={service().label} />
        )
      }
    </Show>
  );
};

const FortIndex: Component = () => {
  const params = useParams<{ fort: string }>();
  const firstRoute = createMemo(() => {
    const enabled = services().find((s) => s.enabled);
    return enabled ? `/forts/${params.fort}${enabled.route}` : null;
  });

  return (
    <Show when={firstRoute()} fallback={<div class="shell-unavailable">No services available.</div>}>
      <Navigate href={firstRoute()!} />
    </Show>
  );
};

export default App;
