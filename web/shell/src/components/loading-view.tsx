// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onCleanup, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import workfortIcon from '../assets/workfort-icon.svg?url';
import { voidOn } from '../lib/void-events';

/** How long something may load before the page says that it is still at it. */
export const SLOW_AFTER_MS = 5_000;

/** How long the view waits before it shows, so that a page that is there at once doesn't flash it first. */
const SHOW_AFTER_MS = 200;
/** As long as `loading-view-in` in global.css. */
const FADE_MS = 200;
/** Loading views this close together are one wait to people: the next one shows without a gap. */
const SAME_WAIT_MS = 100;

/** When the current wait began, and when its last view went away (`Infinity` while one is up). */
let waitStart = -Infinity;
let lastGone = -Infinity;
let shown = 0;

/**
 * Counts a view into the current wait; returns how long that has been going on. With
 * `atOnce` the wait is over, also for the views that follow.
 */
function joinWait(atOnce: boolean): number {
  const now = performance.now();
  if (shown === 0 && now - lastGone > SAME_WAIT_MS) waitStart = now;
  if (atOnce) waitStart = Math.min(waitStart, now - SHOW_AFTER_MS - FADE_MS);
  shown += 1;
  onCleanup(() => {
    shown -= 1;
    lastGone = performance.now();
  });
  return now - waitStart;
}

/**
 * In place of a page while it loads: its icon, what is loading and a spinner, or grey shapes
 * like the page's own. After a while it says that it is still loading and offers a reload.
 */
const LoadingView: Component<{
  /** What is loading, as in "Loading Chat". */
  label: string;
  /** In place of the WorkFort icon. */
  icon?: JSX.Element;
  /** Grey shapes like the page that comes, in place of the icon, the name and the spinner. They show at once. */
  shapes?: JSX.Element;
  /** Shows without the wait and without fading in: for what comes first on a page, which is empty until then. */
  atOnce?: boolean;
  slowAfterMs?: number;
  /** False where the page already says what is wrong and has its own way to try again. */
  slowNotice?: boolean;
  /** Below the spinner once loading is slow. */
  slowExtra?: JSX.Element;
  /** Reloads the page unless given. */
  onReload?: () => void;
}> = (props) => {
  const [slow, setSlow] = createSignal(false);
  const timer = setTimeout(() => setSlow(true), props.slowAfterMs ?? SLOW_AFTER_MS);
  onCleanup(() => clearTimeout(timer));
  const waited = joinWait(props.atOnce === true);
  const notice = () => slow() && props.slowNotice !== false;
  const reload = () => (props.onReload ? props.onReload() : window.location.reload());
  const SLOW = 'Still loading. This can take a moment on a slow connection.';

  return (
    <div
      class={['loading-view', { 'loading-view--shapes': !!props.shapes }]}
      style={{ 'animation-delay': `${Math.round(SHOW_AFTER_MS - waited)}ms` }}
      data-loading-view
    >
      <Show when={props.shapes}>
        <div class="loading-view__shapes" aria-hidden="true">{props.shapes}</div>
      </Show>
      <div class="loading-view__center">
        <Show when={!props.shapes}>
          <span class="loading-view__icon" aria-hidden="true">
            {props.icon ?? <img src={workfortIcon} alt="" width="72" height="72" />}
          </span>
        </Show>
        {/* Read out as one: the notice's own text is hidden from screen readers. */}
        <div class="loading-view__text" role="status" aria-live="polite">
          <p class="loading-view__label">{`Loading ${props.label}`}</p>
          <Show when={notice()}>
            <p class="loading-view__unseen">{SLOW}</p>
          </Show>
        </div>
        <Show when={!props.shapes}>
          {/* Hidden: the spinner announces itself too, and the text above it says more. */}
          <span class="loading-view__spinner" aria-hidden="true"><void-spinner size="lg" /></span>
        </Show>
        <Show when={slow()}>{props.slowExtra}</Show>
        <Show when={notice()}>
          <div class="loading-view__notice">
            <void-card variant="elevated" padding="md" data-loading-slow>
              <void-card-body>
                <p aria-hidden="true">{SLOW}</p>
                <void-button variant="outline" size="lg" data-action="reload" ref={voidOn('void-button', 'void-click', reload)}>
                  Reload
                </void-button>
              </void-card-body>
            </void-card>
          </div>
        </Show>
      </div>
    </div>
  );
};

export default LoadingView;
