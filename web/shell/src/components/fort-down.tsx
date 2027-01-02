// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { checkFort, fortLabel, fortState, forts, loadForts, type FortState } from '../lib/forts';
import { refreshServices } from '../stores/services';
import { voidOn } from '../lib/void-events';
import LoadingView from './loading-view';

const look = (fort: string) => checkFort(forts().find((f) => f.name === fort) ?? { name: fort });

const CantConnect: Component<{ fort: string; onRetry: () => void }> = (props) => (
  <>
    <p>Can't connect to {fortLabel(props.fort)}</p>
    <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => props.onRetry())}>Try again</void-button>
  </>
);

/** A fort that answers has loaded by then. */
const CHECK_AFTER_MS = 1_500;

/**
 * While a fort is asked for its services. One that is down can keep people here for long: then
 * it says so, and tries again. The launcher above leads to the other forts meanwhile.
 */
export const FortLoading: Component<{ fort: string; onRetry: () => void }> = (props) => {
  onSettled(() => {
    void loadForts().catch(() => {});
    const timer = setTimeout(() => void look(props.fort), CHECK_AFTER_MS);
    return () => clearTimeout(timer);
  });
  const retry = async () => {
    if ((await look(props.fort)) !== 'unreachable') props.onRetry();
  };
  return (
    <div class="fort-loading">
      <Show when={fortState(props.fort) === 'unreachable'} fallback={<LoadingView label={fortLabel(props.fort)} atOnce />}>
        <div class="shell-unavailable" role="status" data-fort-down>
          <CantConnect fort={props.fort} onRetry={() => void retry()} />
        </div>
      </Show>
    </div>
  );
};

/**
 * In place of a page while the fort has no services for it: says whether the fort can't be
 * reached, and tries again. The launcher above leads to the other forts meanwhile.
 * `otherwise`: what to say when the fort does answer; without it the page goes on loading.
 */
const FortDown: Component<{ fort: string; otherwise?: string }> = (props) => {
  const [state, setState] = createSignal<FortState>('checking');
  const lookAgain = async () => {
    setState('checking');
    const found = await look(props.fort);
    if (found !== 'unreachable') await refreshServices(props.fort).catch(() => {});
    setState(found);
  };
  const loading = () => state() === 'checking' || (state() !== 'unreachable' && !props.otherwise);
  onSettled(() => void lookAgain());
  return (
    <Show when={!loading()} fallback={<LoadingView label={fortLabel(props.fort)} />}>
      <div class="shell-unavailable" data-fort-down>
        <Show when={state() === 'unreachable'} fallback={props.otherwise}>
          <CantConnect fort={props.fort} onRetry={() => void lookAgain()} />
        </Show>
      </div>
    </Show>
  );
};

export default FortDown;
