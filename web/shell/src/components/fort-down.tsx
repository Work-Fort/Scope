// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { checkFort, fortLabel, forts, type FortState } from '../lib/forts';
import { refreshServices } from '../stores/services';
import { voidOn } from '../lib/void-events';

/**
 * In place of a page while the fort has no services for it: says whether the fort can't be
 * reached, and tries again. The launcher above leads to the other forts meanwhile.
 */
const FortDown: Component<{ fort: string; otherwise: string }> = (props) => {
  const [state, setState] = createSignal<FortState>('checking');
  const look = async () => {
    setState('checking');
    const found = await checkFort(forts().find((f) => f.name === props.fort) ?? { name: props.fort });
    if (found !== 'unreachable') await refreshServices(props.fort).catch(() => {});
    setState(found);
  };
  onSettled(() => void look());
  return (
    <div class="shell-unavailable" data-fort-down>
      <Show when={state() === 'unreachable'} fallback={state() === 'checking' ? 'Loading…' : props.otherwise}>
        <p>Can't connect to {fortLabel(props.fort)}</p>
        <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => void look())}>Try again</void-button>
      </Show>
    </div>
  );
};

export default FortDown;
