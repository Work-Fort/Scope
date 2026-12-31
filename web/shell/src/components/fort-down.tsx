// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { checkFort, fortLabel, forts, type FortState } from '../lib/forts';
import { refreshServices } from '../stores/services';
import { voidOn } from '../lib/void-events';
import LoadingView from './loading-view';

/**
 * In place of a page while the fort has no services for it: says whether the fort can't be
 * reached, and tries again. The launcher above leads to the other forts meanwhile.
 * `otherwise`: what to say when the fort does answer; without it the page goes on loading.
 */
const FortDown: Component<{ fort: string; otherwise?: string }> = (props) => {
  const [state, setState] = createSignal<FortState>('checking');
  const look = async () => {
    setState('checking');
    const found = await checkFort(forts().find((f) => f.name === props.fort) ?? { name: props.fort });
    if (found !== 'unreachable') await refreshServices(props.fort).catch(() => {});
    setState(found);
  };
  const loading = () => state() === 'checking' || (state() !== 'unreachable' && !props.otherwise);
  onSettled(() => void look());
  return (
    <Show when={!loading()} fallback={<LoadingView label={fortLabel(props.fort)} />}>
      <div class="shell-unavailable" data-fort-down>
        <Show when={state() === 'unreachable'} fallback={props.otherwise}>
          <p>Can't connect to {fortLabel(props.fort)}</p>
          <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => void look())}>Try again</void-button>
        </Show>
      </div>
    </Show>
  );
};

export default FortDown;
