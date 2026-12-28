// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { paint, type Span } from './highlight';
import { blocks } from './reveal';
import { scriptLanguage, spansOf } from './spans';

const shown = (pieces: { text: string }[][]) => pieces.flat().map((p) => p.text).join('');

describe('scriptLanguage', () => {
  it('reads the #! line, then the program', () => {
    const cases: [string, string, string | null][] = [
      ['#!/bin/sh\n', '/usr/bin/dash', 'sh'],
      ['#!/bin/bash -e\n', '/usr/bin/bash', 'bash'],
      ['#!/usr/bin/env zsh\n', '/usr/bin/env', 'zsh'],
      ['#!/usr/bin/fish\n', '/usr/bin/fish', 'fish'],
      ['#!/usr/bin/env -S python3.13 -u\n', '/usr/bin/env', 'python'],
      ['#!/opt/run\n', '/usr/bin/python3.13', 'python'],
      ['#!/usr/bin/php\n', '/usr/bin/php', null],
      ['#!/usr/bin/workfort-sudo-approver job-on\n', '/usr/bin/workfort-sudo-approver', null],
      ['#!/usr/bin/awk -f\n', '/usr/bin/awk', null],
      ['echo no first line\n', '/opt/tool', null],
    ];
    for (const [script, executable, language] of cases) expect(scriptLanguage(script, executable), script).toBe(language);
  });
});

describe('paint', () => {
  const SCRIPTS: [string, string][] = [
    ['bash', '#!/bin/bash\n\nset -e\t# note \u202e\nif [ -n "$A\u200b\u200bB" ]; then\r\n  echo \'<b>🙂</b>\' "שלום"\nfi\n'],
    ['bash', '#!/bin/bash\ncat <<EOF\n<script>x</script>\nEOF\necho "never closed\n\u0001'],
    ['zsh', '#!/bin/zsh\nfor f in *(.); do print $f; done'],
    ['fish', '#!/usr/bin/fish\nfunction a --argument b\n  echo "$b" # c\nend\n'],
    ['python', '#!/usr/bin/python3\nimport os\ndef f(a: int) -> str:\n    """doc\u0007"""\n    return f"{a!r}"\n'],
    ['bash', `#!/bin/bash\n${'\u200b'.repeat(500)}echo ${'x'.repeat(20_000)}\n${'echo "a" # b\n'.repeat(500)}`],
  ];

  it('shows exactly what the plain text shows, in colours', async () => {
    for (const [language, script] of SCRIPTS) {
      const plain = blocks(script, 'text');
      const spans = (await spansOf(script, language))!;
      expect(spans.reduce((n, [length]) => n + length, 0)).toBe(script.length);
      const painted = paint(plain, spans)!;
      expect(painted.map((b) => shown([b]))).toEqual(plain.map((b) => shown([b])));
      expect(painted.flat().filter((p) => p.hidden)).toEqual(plain.flat().filter((p) => p.hidden));
      expect(new Set(painted.flat().map((p) => p.kind)).size, language).toBeGreaterThan(2);
    }
  });

  it('knows a comment, a string and a keyword in each language', async () => {
    const cases: [string, string][] = [
      ['sh', 'if true; then echo "text"; fi # note'],
      ['bash', 'if true; then echo "text"; fi # note'],
      ['zsh', 'if true; then echo "text"; fi # note'],
      ['fish', 'if true; echo "text"; end # note'],
      ['python', 'if True: print("text") # note'],
    ];
    for (const [language, script] of cases) {
      const pieces = paint(blocks(script, 'text'), (await spansOf(script, language))!)!.flat();
      const of = (kind: string) => pieces.filter((p) => p.kind === kind).map((p) => p.text).join('|');
      expect(of('keyword'), language).toContain('if');
      expect(of('string'), language).toContain('text');
      expect(of('comment'), language).toContain('note');
    }
  });

  it('leaves a script of very many pieces plain', async () => {
    expect(await spansOf('#!/bin/bash\n' + 'a;"b";\n'.repeat(14_000), '/usr/bin/bash')).toBeNull();
  });

  it('refuses spans of another text', () => {
    const plain = blocks('echo\u200b', 'text');
    const cases: Span[][] = [[], [[4, null]], [[6, 'string']], [[5, null], [1, 'comment']]];
    for (const spans of cases) expect(paint(plain, spans)).toBeNull();
    expect(paint(plain, [[0, 'string'], [2, 'keyword'], [3, null], [0, 'comment']])).toEqual([
      [{ text: 'ec', hidden: false, kind: 'keyword' }, { text: 'ho', hidden: false, kind: null }, { text: '⟨U+200B⟩', hidden: true, raw: 1 }],
    ]);
  });
});
