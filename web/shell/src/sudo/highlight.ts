// SPDX-License-Identifier: Apache-2.0
/**
 * Colours for a script or a command in Review. They only help reading: what is shown comes
 * from `reveal.ts` alone, and all that gets here from the tokenizer is how many
 * characters are of which kind, never text.
 */
import type { HighlightKind } from '@voidable/highlight/tokenize';
import type { Piece } from './reveal';

/** This many UTF-16 units in a row are of one kind. */
export type Span = [length: number, kind: HighlightKind | null];

export interface PaintedPiece extends Piece {
  kind?: HighlightKind | null;
}

/** What runs a script. */
export interface Program {
  executable: string;
  argv: readonly string[];
}

/** A script with what runs it, or without `program` a command line. */
export interface Code {
  text: string;
  program?: Program;
}

/** A text that takes longer stays plain. */
export const HIGHLIGHT_MS = 10_000;

/** A longer text stays plain: that many pieces at once would hold up the window. */
const MAX_CHARS = 100_000;

/**
 * Works out the spans of a text, in a worker: whatever an agent wrote to keep
 * the tokenizer busy, Deny and Approve go on working. `done` isn't called when
 * the text stays plain. Returns a function that ends it.
 */
export function highlight(code: Code, done: (spans: Span[]) => void): () => void {
  if (code.text.length > MAX_CHARS) return () => {};
  let worker: Worker;
  try {
    worker = new Worker(new URL('./highlight-worker.ts', import.meta.url), { type: 'module' });
  } catch (e) {
    console.warn('sudo colours:', e);
    return () => {};
  }
  const stop = () => {
    clearTimeout(timer);
    worker.terminate();
  };
  const timer = setTimeout(stop, HIGHLIGHT_MS);
  worker.onmessage = ({ data }: MessageEvent<Span[] | null>) => {
    stop();
    if (data) done(data);
  };
  worker.onerror = (e) => {
    stop();
    console.warn('sudo colours:', e.message);
  };
  worker.postMessage(code);
  return stop;
}

/**
 * `blocks` with their kinds: the same text in the same order, only in more
 * pieces. `null` when the spans aren't of exactly this text.
 */
export function paint(blocks: Piece[][], spans: Span[]): PaintedPiece[][] | null {
  let at = 0;
  let left = spans[0]?.[0] ?? 0;
  /** Goes on by up to `max` units of one kind. */
  const take = (max: number): Span | null => {
    while (left === 0 && at < spans.length) left = spans[++at]?.[0] ?? 0;
    if (at >= spans.length) return null;
    const n = Math.min(left, max);
    left -= n;
    return [n, spans[at][1]];
  };
  const out: PaintedPiece[][] = [];
  for (const block of blocks) {
    const painted: PaintedPiece[] = [];
    for (const piece of block) {
      const length = piece.raw ?? piece.text.length;
      for (let from = 0; from < length; ) {
        const span = take(length - from);
        if (!span) return null;
        const [n, kind] = span;
        if (!piece.hidden) painted.push({ text: piece.text.slice(from, from + n), hidden: false, kind });
        from += n;
      }
      // Never divided: it stands for its characters as a whole.
      if (piece.hidden) painted.push(piece);
    }
    out.push(painted);
  }
  return take(1) ? null : out;
}
