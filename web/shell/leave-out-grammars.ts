// SPDX-License-Identifier: Apache-2.0
import type { Plugin } from 'vite';

/**
 * Grammars of @voidable/highlight that aren't under MIT, Apache-2.0 or BSD (its
 * THIRD-PARTY.txt): the app is built without them, and src/sudo/spans.ts never asks for them.
 * A <void-code> in one of those languages stays plain, and a heredoc in one looks like a string.
 */
export const leaveOutGrammars = (): Plugin => ({
  name: 'leave-out-grammars',
  enforce: 'pre',
  load: (id) => (/\/(diff|html|toml|yaml)\.grammar\.js$/.test(id) ? 'export default null' : undefined),
});
