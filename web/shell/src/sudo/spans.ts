// SPDX-License-Identifier: Apache-2.0
/** Only for `highlight-worker.ts`: the page itself has none of the tokenizer. */
import { detectLanguage, tokenize, type HighlightLanguage } from '@voidable/highlight/tokenize';
import type { Program, Span } from './highlight';

/** Those whose grammars `leave-out-grammars.ts` leaves out, by themselves or inside another. */
const LEFT_OUT: ReadonlySet<HighlightLanguage> = new Set(['diff', 'html', 'markdown', 'php', 'toml', 'yaml']);

/** A text of more pieces stays plain: each becomes an element, and those of one line are all laid out at once. */
const MAX_SPANS = 50_000;

/** Programs that run the one named in their arguments. */
const WRAPPERS: ReadonlySet<string> = new Set([
  'chroot', 'chrt', 'doas', 'env', 'flock', 'ionice', 'nice', 'nohup', 'nsenter', 'pkexec', 'run0', 'runuser',
  'setpriv', 'setsid', 'stdbuf', 'sudo', 'systemd-run', 'taskset', 'time', 'timeout', 'unshare',
]);

const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** By the name of an interpreter (`python3.13`), else by a file's ending (`deploy.sh`). */
const languageOf = (path: string) => detectLanguage(`#!${base(path).replace(/\s/g, '_')}`) ?? detectLanguage('', path);

/** What a wrapper runs: the first argument, options and variables aside, that says a language. */
function wrapped([, ...args]: readonly string[]): HighlightLanguage | null {
  for (const arg of args) {
    const language = arg.startsWith('-') || arg.includes('=') ? null : languageOf(arg);
    if (language) return language;
  }
  return null;
}

/**
 * The language of a script: from its `#!` line, else from the program that runs it, which may be the
 * script's own file or a wrapper. `null`: it stays plain.
 */
export function scriptLanguage(script: string, { executable, argv }: Program): HighlightLanguage | null {
  const called = argv[0] ?? '';
  const language =
    detectLanguage(script) ??
    languageOf(executable) ??
    languageOf(called) ??
    (WRAPPERS.has(base(executable)) || WRAPPERS.has(base(called)) ? wrapped(argv) : null);
  return language && !LEFT_OUT.has(language) ? language : null;
}

/** What each part of a script is. */
export async function spansOf(script: string, program: Program): Promise<Span[] | null> {
  const language = scriptLanguage(script, program);
  return language && spansIn(script, language);
}

/** What each part of a command line is, which `commandLine` quoted for a shell. */
export const commandSpans = (command: string): Promise<Span[] | null> => spansIn(command, 'bash');

/** Line breaks included. Loads the language from the app's own files. */
async function spansIn(text: string, language: HighlightLanguage): Promise<Span[] | null> {
  const { lines } = await tokenize(text, { language });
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
