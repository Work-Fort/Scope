// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onCleanup, type Component } from 'solid-js';
import { voidOn } from '../lib/void-events';

/** How long a Copy button says what came of a click. */
const COPY_NOTE_MS = 2_000;

/** Copies `text` as it is, not as `Block` shows it: hidden characters stay hidden characters. */
export const CopyButton: Component<{ what: 'command' | 'script' | 'output'; text: string }> = (props) => {
  const [result, setResult] = createSignal<'Copied' | 'Copy failed' | null>(null);
  let latest = 0;
  let reset: ReturnType<typeof setTimeout> | undefined;
  const copy = async () => {
    const mine = ++latest;
    let next: 'Copied' | 'Copy failed' = 'Copied';
    try {
      await navigator.clipboard.writeText(props.text);
    } catch {
      next = 'Copy failed';
    }
    // Another click came after this one, or the request is no longer shown.
    if (mine !== latest) return;
    clearTimeout(reset);
    setResult(next);
    reset = setTimeout(() => setResult(null), COPY_NOTE_MS);
  };
  onCleanup(() => {
    latest += 1;
    clearTimeout(reset);
  });
  return (
    <Show when={props.text}>
      <void-button
        size="sm"
        variant="ghost"
        data-copy={props.what}
        // Only while idle: it would hide the result from screen readers.
        aria-label={result() ? undefined : `Copy ${props.what}`}
        ref={voidOn('void-button', 'void-click', () => void copy())}
      >
        {result() ?? 'Copy'}
      </void-button>
    </Show>
  );
};
