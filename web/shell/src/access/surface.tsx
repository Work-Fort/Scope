// SPDX-License-Identifier: Apache-2.0
/** Shows the shared Access UI (`lib/shared-ui.ts`) of a fort: for the Access pages, and for apps that embed the editor. */
import { createEffect, createSignal, onCleanup, Show, untrack, type Component } from 'solid-js';
import type { AccessProps } from '@workfort/ui/access';
import { sharedAccess, SharedUIError, type VoidableSkew } from '../lib/shared-ui';
import { keepsWork } from '../lib/updates';
import { Banner, Button } from './parts';

/** What to show, without the callback that is the surface's own. */
export type AccessView = AccessProps extends infer P ? P extends unknown ? Omit<P, 'onBusyChange'> : never : never;

const SKEW_WARNINGS: Record<VoidableSkew, string> = {
  'fort-too-old': 'This Fort uses an older UI version. Some controls may look unusual until the Fort is updated.',
  'scope-too-old': 'This Fort uses a newer UI version. Some controls may look unusual until the WorkFort application is updated.',
  unknown: 'This Fort did not report a matching UI version. Some controls may look unusual.',
};

/** `view` is read once: another one is another surface. */
export const AccessSurface: Component<{ view: AccessView }> = (props) => {
  const view = untrack(() => props.view);
  const [state, setState] = createSignal<'loading' | 'shown' | 'failed'>('loading');
  const [problem, setProblem] = createSignal('');
  const [skew, setSkew] = createSignal<VoidableSkew | null>(null);
  const [busy, setBusy] = createSignal(false, { ownedWrite: true }); // The UI also says so while it is unmounted.
  const [attempt, setAttempt] = createSignal(0);
  let el!: HTMLDivElement;
  const draft = `access:${view.fort}/${'service' in view ? view.service : 'bundles'}`;

  createEffect(attempt, () => {
    let left = false;
    let leaving = false;
    let unmount = () => {};
    setState('loading');
    sharedAccess(view.fort).then(({ module, skew: found }) => {
      if (left) return; // The page went on: nothing may appear in it now.
      // The build may be broken, all the more with another Voidable: what it throws stays here.
      unmount = () => {
        leaving = true;
        try { module.unmount(el); } catch (e) { console.error('The shared UI didn’t stop', e); }
        el.replaceChildren();
      };
      // A draft outlives the page that it was made on, and the UI only finds it again once it has
      // loaded. So what was last said of it holds, through failures too, until the UI says
      // otherwise. That it is being unmounted says nothing about the draft.
      const onBusyChange = (now: boolean) => {
        setBusy(now);
        if (!leaving) keepsWork(draft, now);
      };
      try {
        module.mount(el, { ...view, onBusyChange } as AccessProps);
      } catch (e) {
        console.error('The shared UI didn’t start', e);
        unmount(); // Nothing half drawn stays.
        unmount = () => {};
        setProblem("This Fort's UI could not be displayed.");
        setState('failed');
        return;
      }
      setSkew(found);
      setState('shown');
    }).catch((e) => {
      if (left) return;
      if (!(e instanceof SharedUIError)) console.error('The shared UI didn’t start', e);
      setProblem(e instanceof SharedUIError ? e.message : 'This page didn’t start.');
      setState('failed');
    });
    return () => { left = true; unmount(); };
  });

  return (
    // The marker keeps updates from reloading the page over unsaved changes or a running save (lib/updates.ts).
    <div class="access-surface" data-wf-busy={busy() ? 'true' : undefined}>
      <Show when={state() === 'loading'}>
        <void-skeleton shape="rectangular" style="width: 100%; height: 20rem;" aria-label="Loading" />
      </Show>
      <Show when={state() === 'failed'}>
        <Banner color="error">{problem()}</Banner>
        <div><Button onPress={() => setAttempt((n) => n + 1)}>Try again</Button></div>
      </Show>
      <Show when={state() === 'shown' && skew()}>
        {(found) => (
          <void-banner color="warning" data-voidable-skew={found()}>
            <void-banner-title>UI version mismatch</void-banner-title>
            <void-banner-description>{SKEW_WARNINGS[found()]}</void-banner-description>
          </void-banner>
        )}
      </Show>
      <div ref={el} />
    </div>
  );
};
