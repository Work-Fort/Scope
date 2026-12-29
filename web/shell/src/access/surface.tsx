// SPDX-License-Identifier: Apache-2.0
/** Shows the shared Access UI (`lib/shared-ui.ts`) of a fort: for the Access pages, and for apps that embed the editor. */
import { createEffect, createSignal, onCleanup, Show, untrack, type Component } from 'solid-js';
import type { AccessProps } from '@workfort/ui/access';
import { sharedAccess, SharedUIError } from '../lib/shared-ui';
import { keepsWork } from '../lib/updates';
import { Banner, Button } from './parts';

/** What to show, without the callback that is the surface's own. */
export type AccessView = AccessProps extends infer P ? P extends unknown ? Omit<P, 'onBusyChange'> : never : never;

/** `view` is read once: another one is another surface. */
export const AccessSurface: Component<{ view: AccessView }> = (props) => {
  const view = untrack(() => props.view);
  const [state, setState] = createSignal<'loading' | 'shown' | 'compiled' | 'failed'>('loading');
  const [problem, setProblem] = createSignal('');
  const [busy, setBusy] = createSignal(false, { ownedWrite: true }); // The UI also says so while it is unmounted.
  const [attempt, setAttempt] = createSignal(0);
  let el!: HTMLDivElement;
  const draft = `access:${view.fort}/${'service' in view ? view.service : 'bundles'}`;

  createEffect(attempt, () => {
    let left = false;
    let leaving = false;
    let unmount = () => {};
    setState('loading');
    sharedAccess(view.fort).then(({ module, from }) => {
      if (left) return; // The page went on: nothing may appear in it now.
      unmount = () => { leaving = true; module.unmount(el); };
      // A draft outlives the page that it was made on, and the UI only finds it again once it has
      // loaded. So what was last said of it holds, through failures too, until the UI says
      // otherwise. That it is being unmounted says nothing about the draft.
      const onBusyChange = (now: boolean) => {
        setBusy(now);
        if (!leaving) keepsWork(draft, now);
      };
      module.mount(el, { ...view, onBusyChange } as AccessProps);
      setState(from === 'not-delivered' ? 'compiled' : 'shown');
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
      <Show when={state() === 'compiled'}>
        <p class="quiet" data-void-type="caption">Your fort doesn’t deliver its own version of this page yet, so this is the one in the WorkFort application.</p>
      </Show>
      <div ref={el} />
    </div>
  );
};
