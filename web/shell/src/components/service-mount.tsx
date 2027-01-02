import { createMemo, createSignal, Loading, Errored, Show, onCleanup, onSettled, createEffect, untrack, type Component } from 'solid-js';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import { loadedServiceModule, loadServiceModule, type ServiceModule } from '../lib/remotes';
import {
  chatPermalinkLocation,
  clearPendingDeepLink,
  dispatchDeepLink,
  pendingDeepLink,
  stripOneShotParams,
} from '../lib/deep-link';
import { ChatShapes, ChatSidebarShapes } from './chat-shapes';
import LoadingView from './loading-view';
import ServiceIcon from './service-icon';
import type { SidebarMount } from './shell-layout';
import Unavailable from './unavailable';

/** In place of an app while its code loads: Chat's shapes, or the app's icon and name. */
const AppLoading: Component<{
  label: string;
  icon?: string;
  /** Chat's sidebar shapes go in with this, and out again. */
  onSidebar?: (update: (current: SidebarMount | undefined) => SidebarMount | undefined) => void;
  chat: boolean;
}> = (props) => {
  const params = useParams<{ service: string }>();
  if (untrack(() => props.chat)) {
    const sidebar: SidebarMount = { service: untrack(() => params.service), shapes: ChatSidebarShapes, mount() {}, unmount() {} };
    onSettled(() => {
      props.onSidebar?.(() => sidebar);
    });
    const update = untrack(() => props.onSidebar);
    // Unless Chat's own is in its place by then. Later, as a cleanup can't write signals.
    onCleanup(() => queueMicrotask(() => update?.((current) => (current === sidebar ? undefined : current))));
  }
  return (
    <LoadingView
      label={props.label}
      shapes={props.chat ? <ChatShapes /> : undefined}
      icon={<span class="loading-view__app-icon"><ServiceIcon service={{ icon: props.icon }} /></span>}
    />
  );
};

const ServiceMount: Component<{
  name: string;
  label: string;
  connected: boolean;
  /** The app's route, such as `/chat`. */
  route?: string;
  /** Its icon's key (see `ServiceIcon`). */
  icon?: string;
  onSidebar?: (update: (current: SidebarMount | undefined) => SidebarMount | undefined) => void;
  onModule?: (mod: ServiceModule | null) => void;
}> = (props) => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  let containerRef!: HTMLDivElement;

  // The parent passes `service().name` from a service object that is replaced
  // on every service poll; narrow it so only a real name change reloads.
  const serviceName = createMemo(() => props.name);
  // A UI that already loaded comes back without a promise, which would show the
  // <Loading> fallback again.
  const mod = createMemo(() => loadedServiceModule(serviceName()) ?? loadServiceModule(serviceName()));

  const [mountFailed, setMountFailed] = createSignal(false);

  let currentMod: ServiceModule | null = null;

  // Mount/unmount when the module changes (triggered by the service name
  // changing). Only the module is tracked: the other inputs are read when the
  // module mounts, so service polls and navigation never remount the MFE.
  createEffect(
    () => mod(),
    {
      effect: (m) => {
        if (currentMod === m) return;
        props.onModule?.(m);
        setMountFailed(false);

        // Unmount previous
        if (currentMod && containerRef) {
          currentMod.unmount(containerRef);
          containerRef.innerHTML = '';
          currentMod = null;
        }

        if (!containerRef) return;
        const fort = params.fort;
        const link = pendingDeepLink();
        const deliver = link && link.serviceRoute === m.manifest.route ? link : null;
        // `/chat/c/<channel>/<seq>` opened directly: use the query form, so
        // the jump can be dropped from the URL below.
        const permalink =
          m.manifest.route === '/chat' ? chatPermalinkLocation(location.pathname, location.search) : null;
        const { pathname, search } = permalink ?? location;
        const route = deliver
          ? `/forts/${fort}${deliver.path}${deliver.search}${deliver.hash}`
          : `${pathname}${search}${location.hash}`;

        // Mount new
        try {
          m.mount(containerRef, {
            fort,
            apiBase: `/forts/${fort}/api/${props.name}`,
            connected: props.connected,
            route,
          });
        } catch (e) {
          // An uncaught error here would halt the whole shell, including the
          // "Update containers" card that replaces an outdated service.
          console.error(`${props.name}: its UI failed to mount`, e);
          containerRef.innerHTML = '';
          props.onModule?.(null);
          setMountFailed(true);
          return;
        }
        currentMod = m;

        if (deliver) {
          queueMicrotask(() => {
            window.requestAnimationFrame(() => {
              dispatchDeepLink(deliver);
              clearPendingDeepLink();
            });
          });
        } else if (m.manifest.route === '/chat') {
          // Loaded directly with a one-shot chat jump (`?channel=…&seq=…`):
          // the MFE got it via `route`; drop the jump (`seq`, `message_id`)
          // from the URL so a later reload does not jump back to that
          // message. Shallow parameters (`channel`, `view`) stay.
          const stripped = stripOneShotParams(search);
          if (permalink || stripped !== null) {
            navigate(`${pathname}${stripped ?? search}${location.hash}`, { replace: true, scroll: false });
          }
        }
      },
      // A module that fails to load is shown by the <Errored> fallback below.
      error: () => {},
    },
  );

  // Cleanup on component unmount
  onCleanup(() => {
    if (currentMod && containerRef) {
      currentMod.unmount(containerRef);
      currentMod = null;
    }
  });

  return (
    <Errored fallback={<Unavailable label={props.label} />}>
      {/* `on`: another app's page must not stay up, as if frozen, while this one loads. */}
      <Loading
        on={serviceName()}
        fallback={<Show when={serviceName()} keyed>{(_name) => <AppLoading label={props.label} icon={props.icon} chat={props.route === '/chat'} onSidebar={props.onSidebar} />}</Show>}
      >
        <Show
          when={mod() || props.connected}
          fallback={
            <void-banner color="warning">
              <void-banner-description>
                {`${props.label} is starting up or temporarily unavailable. This page will update automatically when it's ready.`}
              </void-banner-description>
            </void-banner>
          }
        >
          <Show when={mountFailed()}>
            <Unavailable
              label={props.label}
              message="Its interface failed to start. It may need an update: update the service, then reload."
            />
          </Show>
          <div ref={containerRef} style="display:contents" />
        </Show>
      </Loading>
    </Errored>
  );
};

export default ServiceMount;
