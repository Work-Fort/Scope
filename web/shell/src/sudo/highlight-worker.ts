// SPDX-License-Identifier: Apache-2.0
import type { Code } from './highlight';
import { commandSpans, spansOf } from './spans';

addEventListener('message', ({ data }: MessageEvent<Code>) => {
  void (data.program ? spansOf(data.text, data.program) : commandSpans(data.text)).then(
    (spans) => postMessage(spans),
    // To the page's `onerror`, which a rejected promise doesn't reach.
    (e: unknown) => setTimeout(() => { throw e; }),
  );
});
