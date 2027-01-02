// SPDX-License-Identifier: Apache-2.0
import { Show, createEffect, createMemo, createSignal, onCleanup, type Component } from 'solid-js';
import workfortIcon from '../assets/workfort-icon.svg?url';
import { checkFortIcon, fortIconUrl } from '../lib/fort-icon';

/** How long the place may stay empty while the fort's picture loads. */
const PATIENCE_MS = 1_000;

/**
 * The fort's icon, `size` CSS pixels wide, or the WorkFort icon: when the fort has none, and
 * while its own can't be shown. The name is always beside it, so it says nothing itself.
 */
const FortIcon: Component<{ fort: string; size: number }> = (props) => {
  const url = createMemo(() => fortIconUrl(props.fort, props.size));
  /** What became of the picture at `url`. */
  const [state, setState] = createSignal<{ url: string; is: 'late' | 'shown' | 'failed' }>({ url: '', is: 'late' });
  const is = () => (state().url === url() ? state().is : 'loading');
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  createEffect(url, (of) => {
    clearTimeout(timer);
    if (of) timer = setTimeout(() => setState((now) => (now.url === of ? now : { url: of, is: 'late' })), PATIENCE_MS);
  });
  const failed = (of: string) => {
    setState({ url: of, is: 'failed' });
    void checkFortIcon(props.fort);
  };

  return (
    <span
      class="fort-icon"
      style={{ width: `${props.size}px`, height: `${props.size}px` }}
      data-fort-icon={is() === 'shown' ? 'own' : url() && is() === 'loading' ? 'loading' : 'default'}
      aria-hidden="true"
    >
      <Show when={!url() || is() === 'late' || is() === 'failed'}>
        <img src={workfortIcon} alt="" draggable="false" />
      </Show>
      <Show when={is() !== 'failed' && url()} keyed>
        {(of) => (
          <img
            src={of}
            alt=""
            draggable="false"
            // Without a picture yet, browsers may draw a broken one.
            class={{ 'fort-icon__waiting': is() !== 'shown' }}
            onLoad={() => setState({ url: of, is: 'shown' })}
            onError={() => failed(of)}
          />
        )}
      </Show>
    </span>
  );
};

export default FortIcon;
