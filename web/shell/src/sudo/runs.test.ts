// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { SudoRun, SudoStream } from './api';
import { MAX_BEHIND, OutputReader, SKIPPED, elapsed, outcome, shownOutput } from './runs';

const run = (over: Partial<SudoRun> = {}): SudoRun => ({
  id: 'a', requester: 'bot', host: 'pc', command: 'id', is_script: false, state: 'completed', approved_at: 0,
  started_at: 1_000, ended_at: 213_900, exit_code: 0, timed_out: false, reason: null, result_read: false, ...over,
});

describe('outcome', () => {
  it('is Done only for an end with 0', () => {
    expect(outcome(run())).toEqual({ word: 'Done', more: '', tone: 'success' });
    expect(outcome(run({ state: 'running', exit_code: null }))).toMatchObject({ word: 'Running' });
    expect(outcome(run({ exit_code: 1 }))).toMatchObject({ word: 'Failed', more: 'the command ended with error 1' });
    expect(outcome(run({ state: 'not_run', exit_code: null }))).toMatchObject({ word: 'Failed', more: 'the command did not start' });
    expect(outcome(run({ exit_code: null }))).toMatchObject({ word: 'Ended', more: 'result unknown', tone: 'neutral' });
    expect(outcome(run({ state: 'new' as never }))).toMatchObject({ word: 'Ended', more: 'result unknown', tone: 'neutral' });
  });
  it('says that a time limit stopped it, and no exit code', () => {
    expect(outcome(run({ timed_out: true, exit_code: 137 }))).toMatchObject({ word: 'Failed', more: 'stopped at the time limit' });
  });
});

it('elapsed counts whole seconds from the start', () => {
  expect(elapsed(run(), 0)).toBe('3:32');
  expect(elapsed(run({ state: 'running', ended_at: null }), 73_999)).toBe('1:12');
  expect(elapsed(run({ state: 'running', ended_at: null }), 500)).toBe('0:00');
  expect(elapsed(run({ state: 'running', started_at: null, ended_at: null }), 9_000)).toBe('0:00');
  expect(elapsed(run({ state: 'not_run', started_at: null }), 9_000)).toBe('');
});

describe('OutputReader', () => {
  const files = (): Record<SudoStream, number[]> => ({ stdout: [], stderr: [] });
  const bytes = (text: string) => [...new TextEncoder().encode(text)];
  const reader = (from: Record<SudoStream, number[]>, most: number) => {
    const pieces: string[] = [];
    const r = new OutputReader(async (stream, offset) => ({
      size: from[stream].length,
      data: btoa(String.fromCharCode(...from[stream].slice(offset, offset + most))),
    }), (p) => pieces.push(p));
    return { r, pieces };
  };
  it('puts the streams together as they arrive, and characters that were split', async () => {
    const from = files();
    const { r, pieces } = reader(from, 2);
    from.stdout.push(...bytes('é€ one\ntwo'));
    await r.pull();
    from.stderr.push(...bytes('oops\n'));
    await r.pull();
    from.stdout.push(...bytes(' three\n'));
    await r.pull();
    await r.pull();
    expect(r.text).toBe('é€ one\ntwo\noops\n three\n');
    expect(pieces.join('')).toBe(r.text);
  });
  it('skips to the end of an output that is far ahead', async () => {
    const asked: number[] = [];
    const r = new OutputReader(async (stream, offset) => {
      if (stream === 'stderr') return { size: 0, data: null };
      asked.push(offset);
      return { size: MAX_BEHIND + 10, data: offset === 10 ? btoa('end') : '' };
    }, () => {});
    await r.pull();
    expect(asked).toEqual([0, 10, 13]);
    expect(r.text).toBe(`${SKIPPED}end`);
  });
});

it('hidden characters in output are written out, and the log gets its control characters', () => {
  expect(shownOutput('a\u202eb\t\u001b[32mok\u001b[0m\r\n')).toBe('a⟨U+202E⟩b\t\u001b[32mok\u001b[0m\r\n');
});
