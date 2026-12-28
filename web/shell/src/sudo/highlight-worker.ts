// SPDX-License-Identifier: Apache-2.0
import { spansOf } from './spans';

addEventListener('message', ({ data }: MessageEvent<{ script: string; executable: string }>) => {
  void spansOf(data.script, data.executable).then(
    (spans) => postMessage(spans),
    // To the page's `onerror`, which a rejected promise doesn't reach.
    (e: unknown) => setTimeout(() => { throw e; }),
  );
});
