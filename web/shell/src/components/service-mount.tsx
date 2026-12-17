import { createMemo, Loading, Errored, Show, onCleanup, createEffect, type Component } from 'solid-js';
import { useLocation, useParams } from '@solidjs/router';
import { loadServiceModule, type ServiceModule } from '../lib/remotes';
import { clearPendingDeepLink, dispatchDeepLink, pendingDeepLink } from '../lib/deep-link';
import Unavailable from './unavailable';

const ServiceMount: Component<{
  name: string;
  label: string;
  connected: boolean;
  onModule?: (mod: ServiceModule | null) => void;
}> = (props) => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  let containerRef!: HTMLDivElement;

  const mod = createMemo(() => loadServiceModule(props.name));

  let currentMod: ServiceModule | null = null;

  // Mount/unmount when the module changes (triggered by props.name changing).
  // Unmounts the previous service before mounting the new one. Only a module
  // change (re)mounts; the other inputs are read when the module mounts.
  createEffect(
    () => ({
      m: mod(),
      connected: props.connected,
      fort: params.fort,
      name: props.name,
      route: `${location.pathname}${location.search}${location.hash}`,
      link: pendingDeepLink(),
    }),
    {
      effect: ({ m, connected, fort, name, route, link }) => {
        if (currentMod === m) return;
        props.onModule?.(m);

        // Unmount previous
        if (currentMod && containerRef) {
          currentMod.unmount(containerRef);
          containerRef.innerHTML = '';
          currentMod = null;
        }

        // Mount new
        if (containerRef) {
          m.mount(containerRef, {
            fort,
            apiBase: `/forts/${fort}/api/${name}`,
            connected,
            route,
          });
          currentMod = m;
          if (link && link.serviceRoute === m.manifest.route) {
            queueMicrotask(() => {
              window.requestAnimationFrame(() => {
                dispatchDeepLink(link);
                clearPendingDeepLink();
              });
            });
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
      <Loading fallback={<void-skeleton shape="rectangular" style="width: 100%; height: 200px;" />}>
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
          <div ref={containerRef} style="display:contents" />
        </Show>
      </Loading>
    </Errored>
  );
};

export default ServiceMount;
