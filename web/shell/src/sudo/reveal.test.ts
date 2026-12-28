// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { age, blocks, commandLine, countdown, reveal, revealed, size } from './reveal';

describe('reveal', () => {
  it('writes out what does not show or reorders the text', () => {
    const cases: [string, string][] = [
      ['\u202e', '202E'], ['\u2066', '2066'], ['\u200b', '200B'], ['\ufeff', 'FEFF'], ['\u0007', '0007'],
      ['\u001b', '001B'], ['\r', '000D'], ['\u00ad', '00AD'], ['\u3164', '3164'], ['\u00a0', '00A0'],
      ['\u2028', '2028'], ['\u{e0041}', 'E0041'], ['\ufe0f', 'FE0F'], ['\u2800', '2800'], ['\u009b', '009B'],
    ];
    for (const [c, name] of cases) {
      for (const mode of ['text', 'line'] as const) {
        expect(reveal(`a${c}b`, mode)).toEqual([
          { text: 'a', hidden: false },
          { text: `⟨U+${name}⟩`, hidden: true, raw: c.length },
          { text: 'b', hidden: false },
        ]);
      }
    }
  });

  it('leaves line breaks and tabs only in scripts and previews', () => {
    expect(revealed('a\n\tb', 'text')).toBe('a\n\tb');
    expect(reveal('a\n\tb', 'text').some((p) => p.hidden)).toBe(false);
    expect(revealed('a\n\tb')).toBe('a⟨U+000A⟩\n⟨U+0009⟩b');
  });

  it('counts a long run of the same character', () => {
    expect(revealed('a\u200b\u200bb')).toBe('a⟨U+200B⟩⟨U+200B⟩b');
    expect(revealed(`a${'\u200b'.repeat(500)}\u0007b`)).toBe('a⟨U+200B × 500⟩⟨U+0007⟩b');
    expect(revealed('\n'.repeat(20), 'text')).toBe('\n'.repeat(20));
  });

  it('leaves ordinary text of any script alone', () => {
    const text = 'grüße 日本語 עברית 🙂 <b>&amp;</b> **x**';
    expect(reveal(text, 'line')).toEqual([{ text, hidden: false }]);
  });
});

describe('blocks', () => {
  const join = (text: string) => blocks(text, 'text').flat().map((p) => p.text).join('');

  it('keeps all of the largest script, in blocks of limited size', () => {
    const lines = 'echo "some line of a script" # 🙂\n'.repeat(30_000);
    const oneLine = '🙂x'.repeat(200_000);
    const blank = '\n'.repeat(1024 * 1024);
    for (const text of [lines, oneLine, blank, 'x', '']) {
      expect(join(text)).toBe(text);
      for (const b of blocks(text, 'text')) expect(b.map((p) => p.text).join('').length).toBeLessThan(17_000);
    }
  });

  it('writes out every hidden character of a script made of them, without a node for each', () => {
    const text = 'a\u0001'.repeat(512 * 1024);
    const shown = blocks(text, 'text');
    expect(shown.flat().map((p) => p.text).join('')).toBe('a⟨U+0001⟩'.repeat(512 * 1024));
    expect(shown.flat().length).toBeLessThan(20_000);
    for (const b of shown) expect(b.length).toBeLessThanOrEqual(500);
  });

  it('spreads many highlights over blocks, broken only at line breaks unless a line is very long', () => {
    const lines = 'a\u0001b\u200b🙂\n'.repeat(1_000);
    const shown = blocks(lines, 'text');
    expect(join(lines)).toBe(revealed(lines, 'text'));
    expect(shown.flat().filter((p) => p.hidden)).toHaveLength(2_000);
    for (const b of shown) {
      expect(b.length).toBeLessThanOrEqual(500);
      expect(b[b.length - 1].text.endsWith('\n')).toBe(true);
    }
    // A line that is only long because of its hidden characters stays whole.
    expect(blocks('a\u0001'.repeat(1_000), 'text')).toHaveLength(1);
    const long = '🙂\u0001'.repeat(20_000);
    expect(join(long)).toBe('🙂⟨U+0001⟩'.repeat(20_000));
  });
});

it('quotes a command so that its arguments can be told apart', () => {
  expect(commandLine(['ls', '-l', 'a b', '', "it's", '$x', 'é'])).toBe("ls -l 'a b' '' 'it'\\''s' '$x' 'é'");
});

it('says how long ago, how long left and how large', () => {
  expect([3e3, 45e3, 60e3, 7.3e6, 2e8, -5e3].map(age)).toEqual([
    'just now', '45 seconds ago', '1 minute ago', '2 hours ago', '2 days ago', 'just now',
  ]);
  expect([0, 4_200, 245_000, 3_723_000].map(countdown)).toEqual(['0:00', '0:05', '4:05', '1:02:03']);
  expect([size('a\nb\n'), size('é'), size('x'.repeat(1024 * 1024))]).toEqual([
    '2 lines, 4 bytes', '1 line, 2 bytes', '1 line, 1.0 MiB',
  ]);
});
