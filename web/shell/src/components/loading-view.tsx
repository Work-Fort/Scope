// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onCleanup, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { voidOn } from '../lib/void-events';

/** How long something may load before the page says that it is still at it. */
export const SLOW_AFTER_MS = 5_000;

/** Widths of the grey rows' names, repeated down the page. */
const ROW_WIDTHS = ['32%', '40%', '26%', '36%', '22%', '30%'];

/**
 * In place of a page while it loads: what is loading, over grey rows where the content
 * will be. After a while it says that it is still loading and offers a reload.
 */
const LoadingView: Component<{
  /** What is loading, as in "Loading Chat…". */
  label: string;
  /** A narrow column with a few rows, for the pages outside a fort. */
  compact?: boolean;
  slowAfterMs?: number;
  /** False where the page already says what is wrong and has its own way to try again. */
  slowNotice?: boolean;
  /** Below the rows once loading is slow. */
  slowExtra?: JSX.Element;
  /** Reloads the page unless given. */
  onReload?: () => void;
}> = (props) => {
  const [slow, setSlow] = createSignal(false);
  const timer = setTimeout(() => setSlow(true), props.slowAfterMs ?? SLOW_AFTER_MS);
  onCleanup(() => clearTimeout(timer));
  const notice = () => slow() && props.slowNotice !== false;
  const reload = () => (props.onReload ? props.onReload() : window.location.reload());
  const rows = () => Array.from({ length: props.compact ? 4 : 18 }, (_, i) => ROW_WIDTHS[i % ROW_WIDTHS.length]);

  return (
    <div class={['loading-view', { 'loading-view--compact': !!props.compact }]} data-loading-view>
      <div class="loading-view__head">
        {/* Hidden: the spinner announces itself too, and the text beside it says more. */}
        <span class="loading-view__spinner" aria-hidden="true"><void-spinner /></span>
        <div class="loading-view__text" role="status" aria-live="polite">
          <p class="loading-view__label">{`Loading ${props.label}…`}</p>
          <Show when={notice()}>
            <p class="loading-view__slow">Still loading — this can take a moment on a slow connection.</p>
          </Show>
        </div>
        <Show when={notice()}>
          <void-button variant="outline" data-action="reload" ref={voidOn('void-button', 'void-click', reload)}>
            Reload
          </void-button>
        </Show>
      </div>
      <div class="loading-view__rows" aria-hidden="true">
        <For each={rows()}>
          {(width) => (
            <div class="loading-view__row">
              <void-skeleton style={`width: ${width}`} />
              <void-skeleton style="width: 14%" />
            </div>
          )}
        </For>
      </div>
      <Show when={slow()}>{props.slowExtra}</Show>
    </div>
  );
};

export default LoadingView;
