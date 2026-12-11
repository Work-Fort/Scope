import { createResource, Suspense, ErrorBoundary, Show, onCleanup, createEffect, untrack, type Component } from 'solid-js';
import { useParams } from '@solidjs/router';
import { loadServiceModule, type ServiceModule } from '../lib/remotes';
import Unavailable from './unavailable';

const ServiceMount: Component<{
  name: string;
  label: string;
  connected: boolean;
  onModule?: (mod: ServiceModule | null) => void;
}> = (props) => {
  const params = useParams<{ fort: string }>();
  let containerRef!: HTMLDivElement;

  const [mod] = createResource(
    () => props.name,
    async (name) => {
      const m = await loadServiceModule(name);
      props.onModule?.(m);
      return m;
    },
  );

  let currentMod: ServiceModule | null = null;

  // Mount/unmount when the module changes (triggered by props.name changing).
  // Unmounts the previous service before mounting the new one.
  createEffect(() => {
    const m = mod();

    // Unmount previous if different
    if (currentMod && currentMod !== m && containerRef) {
      currentMod.unmount(containerRef);
      containerRef.innerHTML = '';
      currentMod = null;
    }

    // Mount new
    if (m && containerRef && currentMod !== m) {
      const connected = untrack(() => props.connected);
      const fort = untrack(() => params.fort);
      const name = untrack(() => props.name);
      m.mount(containerRef, {
        fort,
        apiBase: `/forts/${fort}/api/${name}`,
        connected,
      });
      currentMod = m;
    }
  });

  // Cleanup on component unmount
  onCleanup(() => {
    if (currentMod && containerRef) {
      currentMod.unmount(containerRef);
      currentMod = null;
    }
  });

  return (
    <ErrorBoundary fallback={<Unavailable label={props.label} />}>
      <Suspense fallback={<void-skeleton shape="rectangular" style="width: 100%; height: 200px;" />}>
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
      </Suspense>
    </ErrorBoundary>
  );
};

export default ServiceMount;
