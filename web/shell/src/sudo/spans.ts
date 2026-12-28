// SPDX-License-Identifier: Apache-2.0
/** Only for `highlight-worker.ts`: the page itself has none of the tokenizer. */
import { detectLanguage, resolveLanguage, tokenize, type HighlightLanguage } from '@voidable/highlight/tokenize';
import type { Span } from './highlight';

/** Those whose grammars `vite.config.ts` leaves out, by themselves or inside another. */
const LEFT_OUT: ReadonlySet<HighlightLanguage> = new Set(['diff', 'html', 'markdown', 'php', 'toml', 'yaml']);

/** A script of more pieces stays plain: each becomes an element, and those of one line are all laid out at once. */
const MAX_SPANS = 50_000;

/** The language of a script: from its `#!` line, else from the program that runs it. `null`: it stays plain. */
export function scriptLanguage(script: string, executable: string): HighlightLanguage | null {
  const program = executable.slice(executable.lastIndexOf('/') + 1).replace(/[\d.]+$/, '');
  const language = detectLanguage(script) ?? resolveLanguage(program);
  return language && !LEFT_OUT.has(language) ? language : null;
}

/** What each part of a script is, line breaks included. Loads the language from the app's own files. */
export async function spansOf(script: string, executable: string): Promise<Span[] | null> {
  const language = scriptLanguage(script, executable);
  if (!language) return null;
  const { lines } = await tokenize(script, { language });
  const spans: Span[] = [];
  const add = (length: number, kind: Span[1]) => {
    const last = spans[spans.length - 1];
    if (last && last[1] === kind) last[0] += length;
    else spans.push([length, kind]);
  };
  lines.forEach((line, i) => {
    if (i > 0) add(1, null);
    for (const { text, kind } of line) add(text.length, kind);
  });
  return spans.length > MAX_SPANS ? null : spans;
}
