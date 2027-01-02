// SPDX-License-Identifier: Apache-2.0
/** How an approved request stands, in words, and its output as it arrives. */
import type { SudoOutputPart, SudoRun, SudoStream } from './api';
import { countdown, revealed } from './reveal';

export interface Outcome {
  /** The one word for it. Screen readers get only this. */
  word: 'Running' | 'Done' | 'Failed' | 'Ended';
  /** What goes after the word, with a comma. */
  more: string;
  tone: 'default' | 'success' | 'error' | 'warning';
}

/** Only an end with 0 is "Done", and what isn't known never passes for it. */
export function outcome(run: SudoRun): Outcome {
  if (run.state === 'running') return { word: 'Running', more: '', tone: 'default' };
  if (run.state === 'not_run') return { word: 'Failed', more: 'it was approved but not run', tone: 'error' };
  if (run.timed_out) return { word: 'Failed', more: 'stopped at its time limit', tone: 'error' };
  if (run.state !== 'completed' || run.exit_code === null) return { word: 'Ended', more: 'exit code unknown', tone: 'warning' };
  if (run.exit_code === 0) return { word: 'Done', more: '', tone: 'success' };
  return { word: 'Failed', more: `the command ended with error ${run.exit_code}`, tone: 'error' };
}

/** How long it has run, or ran, such as `1:12`. Empty if it never started. */
export function elapsed(run: SudoRun, now: number): string {
  if (run.started_at === null) return run.state === 'running' ? countdown(0) : '';
  const ms = Math.max(0, (run.ended_at ?? now) - run.started_at);
  return countdown(Math.floor(ms / 1000) * 1000);
}

/** More unread output than this is skipped, up to this much before its end. */
export const MAX_BEHIND = 4 * 1024 * 1024;
/** Characters kept for Copy. */
const MAX_TEXT = 8 * 1024 * 1024;
/** Stands for output that was skipped. */
export const SKIPPED = '…\n';

const STREAMS: SudoStream[] = ['stdout', 'stderr'];

/** Reads both streams of a run piece by piece, and puts them together as they arrive. */
export class OutputReader {
  /** What the command printed, exactly. */
  text = '';
  private readonly at = new Map(STREAMS.map((s) => [s, { offset: 0, decoder: new TextDecoder() }]));
  private last: SudoStream | null = null;

  constructor(
    private readonly read: (stream: SudoStream, offset: number) => Promise<SudoOutputPart>,
    /** Gets each new piece. */
    private readonly onText: (piece: string) => void,
  ) {}

  /** Reads all that there is now. */
  async pull(): Promise<void> {
    for (const stream of STREAMS) {
      const at = this.at.get(stream)!;
      for (;;) {
        const part = await this.read(stream, at.offset);
        if (part.size - at.offset > MAX_BEHIND) {
          at.offset = part.size - MAX_BEHIND;
          at.decoder = new TextDecoder();
          this.add(stream, SKIPPED);
          continue;
        }
        const bytes = Uint8Array.from(atob(part.data ?? ''), (c) => c.charCodeAt(0));
        if (bytes.length === 0) break;
        at.offset += bytes.length;
        // A character may be split between two parts.
        this.add(stream, at.decoder.decode(bytes, { stream: true }));
      }
    }
  }

  private add(stream: SudoStream, piece: string): void {
    if (!piece) return;
    // The two don't run into each other within a line.
    const open = this.last !== null && this.last !== stream && !this.text.endsWith('\n');
    const whole = open ? `\n${piece}` : piece;
    this.last = stream;
    this.text = (this.text + whole).slice(-MAX_TEXT);
    this.onText(whole);
  }
}

/**
 * Output with the characters written out that don't show, or that change the order of the
 * text. Control characters stay: the log draws colours and progress lines from them, and
 * drops the rest.
 */
export const shownOutput = (piece: string): string =>
  piece.replace(/[^\p{Cc}]+/gu, (part) => revealed(part, 'text'));
