// SPDX-License-Identifier: Apache-2.0
import { createSignal, onCleanup, type Accessor } from 'solid-js';

/** As wide as a phone; the same width as in `global.css`. */
const NARROW = '(max-width: 40rem)';

/** Whether the window is that narrow now. */
export function createNarrow(): Accessor<boolean> {
  const query = typeof window.matchMedia === 'function' ? window.matchMedia(NARROW) : undefined;
  const [narrow, setNarrow] = createSignal(query?.matches ?? false);
  const changed = () => setNarrow(query!.matches);
  query?.addEventListener('change', changed);
  onCleanup(() => query?.removeEventListener('change', changed));
  return narrow;
}
