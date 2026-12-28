// SPDX-License-Identifier: Apache-2.0
/**
 * Makes characters visible that don't show, or that change how the text around
 * them shows, in what an agent wrote. Only for display: the text itself is never
 * changed or sent back.
 */

/** Control and format characters, odd spaces, blank letters, private and unassigned ones. */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;
const HIDDEN_RUNS = new RegExp(`(?:${HIDDEN.source})+`, 'gu');

/**
 * `text`: line breaks and tabs stay as they are (scripts, `details`).
 * `line`: they are shown too (commands, folders, warnings), and a line break
 * still breaks the line.
 */
export type RevealMode = 'text' | 'line';

export interface Piece {
  text: string;
  /** `text` stands for characters that would not show. */
  hidden: boolean;
  /** Only when `hidden`: how many UTF-16 units of the original it stands for. */
  raw?: number;
}

/** More of the same hidden character in a row than this are written as a number. */
const MAX_REPEAT = 8;

const code = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

function name(c: string, mode: RevealMode): string {
  if (mode === 'text' && (c === '\n' || c === '\t')) return c;
  return c === '\n' ? `${code(c)}\n` : code(c);
}

/** Splits a text into what shows by itself and what is made visible. */
export function reveal(text: string, mode: RevealMode): Piece[] {
  const out: Piece[] = [];
  const add = (piece: string, hidden: boolean, raw = 0) => {
    if (!piece) return;
    const last = out[out.length - 1];
    if (last && last.hidden === hidden) last.text += piece;
    else out.push(hidden ? { text: piece, hidden, raw: 0 } : { text: piece, hidden });
    if (hidden) out[out.length - 1].raw! += raw;
  };
  let from = 0;
  for (const match of text.matchAll(HIDDEN_RUNS)) {
    add(text.slice(from, match.index), false);
    const run = [...match[0]];
    for (let i = 0, end = 0; i < run.length; i = end) {
      end = i;
      while (end < run.length && run[end] === run[i]) end += 1;
      const shown = name(run[i], mode);
      const raw = run[i].length * (end - i);
      // Many of the same are counted, not repeated.
      if (shown !== run[i] && run[i] !== '\n' && end - i > MAX_REPEAT) {
        add(`${shown.slice(0, -1)} × ${end - i}⟩`, true, raw);
      } else {
        add(shown.repeat(end - i), shown !== run[i], raw);
      }
    }
    from = match.index + match[0].length;
  }
  add(text.slice(from), false);
  return out;
}

export const revealed = (text: string, mode: RevealMode = 'line') =>
  reveal(text, mode).map((p) => p.text).join('');

/** Lines in one block of a long text; the browser lays out only the blocks in view. */
const BLOCK_LINES = 100;
const BLOCK_CHARS = 8_000;
/** Pieces in one block: WebKit takes long to paint thousands of highlights, in view or not. */
const BLOCK_PIECES = 500;
/** More highlights than this are left out: the characters are still written out. */
const MAX_MARKS = 5_000;

/** A long text in blocks that each start on a new line, or continue a very long one. */
export function blocks(text: string, mode: RevealMode): Piece[][] {
  const out: Piece[][] = [];
  // Not in the middle of a character.
  const whole = (i: number) => (/[\uD800-\uDBFF]/.test(text[i - 1]) ? i + 1 : i);
  let marks = 0;
  let at = 0;
  while (at < text.length) {
    let end = at;
    for (let lines = 0; lines < BLOCK_LINES && end < text.length && end - at < BLOCK_CHARS; lines++) {
      const next = text.indexOf('\n', end);
      end = next < 0 ? text.length : next + 1;
    }
    const long = end - at > 2 * BLOCK_CHARS;
    if (long) end = whole(at + BLOCK_CHARS);
    let pieces = reveal(text.slice(at, end), mode);
    while (marks <= MAX_MARKS && pieces.length > BLOCK_PIECES) {
      const half = at + Math.ceil((end - at) / 2);
      const line = text.lastIndexOf('\n', half - 1) + 1;
      // Only a very long line is broken where it has no line break.
      const next = line > at ? line : long ? whole(half) : text.indexOf('\n', half) + 1;
      if (next <= at || next >= end) break;
      end = next;
      pieces = reveal(text.slice(at, end), mode);
    }
    marks += pieces.filter((p) => p.hidden).length;
    out.push(marks > MAX_MARKS ? [{ text: pieces.map((p) => p.text).join(''), hidden: false }] : pieces);
    at = end;
  }
  return out;
}

/** The command quoted for a shell, as `one_line` in `crates/sudo-approver` does. */
export function commandLine(argv: readonly string[]): string {
  return argv
    .map((a) => (/^[A-Za-z0-9_\-./:=@%+,]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`))
    .join(' ');
}

const units: [string, number][] = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
];

/** How long ago something was. */
export function age(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  for (const [unit, size] of units) {
    const n = Math.floor(seconds / size);
    if (n > 0) return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  }
  return seconds < 10 ? 'just now' : `${seconds} seconds ago`;
}

/** The time left, such as `4:05` or `1:02:03`. */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const [h, m] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)];
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

export function size(text: string): string {
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  const bytes = new TextEncoder().encode(text).length;
  const amount =
    bytes < 1024 ? `${bytes} bytes` : bytes < 1024 ** 2 ? `${Math.round(bytes / 1024)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${lines.toLocaleString('en')} ${lines === 1 ? 'line' : 'lines'}, ${amount}`;
}
