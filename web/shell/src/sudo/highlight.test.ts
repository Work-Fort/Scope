// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { paint, type Span } from './highlight';
import { blocks, commandLine } from './reveal';
import { commandSpans, scriptLanguage, spansOf } from './spans';

const by = (executable: string) => ({ executable, argv: [executable] });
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
    for (const [script, executable, language] of cases) expect(scriptLanguage(script, by(executable)), script).toBe(language);
  });

  it('goes by the file name and by what a wrapper runs when there is no #! line', () => {
    const cases: [string[], string | null][] = [
      ...Object.entries({
        sh: 'sh', bash: 'bash', zsh: 'zsh', fish: 'fish', py: 'python', js: 'javascript', ts: 'typescript',
        go: 'go', rs: 'rust', rb: 'ruby', php: null, yaml: null, txt: null,
      }).map(([ending, language]): [string[], string | null] => [[`/srv/my tools/run.${ending}`], language]),
      [['/usr/bin/node', '/srv/run'], 'javascript'],
      [['/usr/bin/env', 'python3', '/srv/run'], 'python'],
      [['/usr/bin/env', '-i', 'A=run.py', '/usr/bin/fish', '/srv/run.sh'], 'fish'],
      [['/usr/bin/timeout', '30', '/srv/run.rb'], 'ruby'],
      [['/usr/bin/env', 'VAR=1', '/opt/tool'], null],
      [['/usr/bin/env'], null],
      // Not a wrapper: its arguments say nothing about the script.
      [['/opt/tool', '/srv/run.py'], null],
    ];
    for (const [argv, language] of cases) {
      expect(scriptLanguage('echo\n', { executable: argv[0], argv }), argv.join(' ')).toBe(language);
    }
    // A link, called by another name than its file's.
    expect(scriptLanguage('echo\n', { executable: '/srv/current', argv: ['/srv/run.sh'] })).toBe('sh');
    expect(scriptLanguage('#!/bin/bash\n', by('/srv/run.py'))).toBe('bash');
  });
});

describe('paint', () => {
  const SCRIPTS: [string, string][] = [
    ['bash', '#!/bin/bash\n\nset -e\t# note \u202e\nif [ -n "$A\u200b\u200bB" ]; then\r\n  echo \'<b>🙂</b>\' "שלום"\nfi\n'],
    ['bash', '#!/bin/bash\ncat <<EOF\n<script>x</script>\nEOF\necho "never closed\n\u0001'],
    ['zsh', '#!/bin/zsh\nfor f in *(.); do print $f; done'],
    ['fish', '#!/usr/bin/fish\nfunction a --argument b\n  echo "$b" # c\nend\n'],
    ['python', '#!/usr/bin/python3\nimport os\ndef f(a: int) -> str:\n    """doc\u0007"""\n    return f"{a!r}"\n'],
    ['bash', "#!/bin/bash\ncat > /srv/a <<'PYEOF'\n#!/usr/bin/env python3\n\nx = '\u202eשלום🙂\u200b\u200b'\t# note\r\nPYEOF\necho done\n"],
    ['bash', "#!/bin/bash\ncat <<-PY\n\t\tprint('a')\n\n\tPY\ncat <<'PY'\n'''never closed\n"],
    ['bash', `#!/bin/bash\n${'\u200b'.repeat(500)}echo ${'x'.repeat(20_000)}\n${'echo "a" # b\n'.repeat(500)}`],
  ];

  it('shows exactly what the plain text shows, in colours', async () => {
    for (const [language, script] of SCRIPTS) {
      const plain = blocks(script, 'text');
      const spans = (await spansOf(script, by(language)))!;
      expect(spans.reduce((n, [length]) => n + length, 0)).toBe(script.length);
      const painted = paint(plain, spans)!;
      expect(painted.map((b) => shown([b]))).toEqual(plain.map((b) => shown([b])));
      expect(painted.flat().filter((p) => p.hidden)).toEqual(plain.flat().filter((p) => p.hidden));
      expect(new Set(painted.flat().map((p) => p.kind)).size, language).toBeGreaterThan(2);
    }
  });

  it('shows exactly what the plain command shows, in colours', async () => {
    const commands = [
      ['/usr/bin/systemctl', 'restart', 'nginx', '--now'],
      ['/usr/bin/bash', '-c', 'for f in *; do\n\techo "$f" # \u202enote\r\ndone', "it's", '', 'שלום'],
      ['/usr/bin/echo', "never 'closed", '<<EOF\n<b>x</b>', '\u200b'.repeat(500), '#!/usr/bin/python3\n🙂'],
    ];
    for (const argv of commands) {
      const text = commandLine(argv);
      const plain = blocks(text, 'line');
      const painted = paint(plain, (await commandSpans(text))!)!;
      expect(painted.map((b) => shown([b]))).toEqual(plain.map((b) => shown([b])));
      expect(painted.flat().filter((p) => p.hidden)).toEqual(plain.flat().filter((p) => p.hidden));
      expect(painted.flat().some((p) => p.kind), text).toBe(true);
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
      const pieces = paint(blocks(script, 'text'), (await spansOf(script, by(language)))!)!.flat();
      const of = (kind: string) => pieces.filter((p) => p.kind === kind).map((p) => p.text).join('|');
      expect(of('keyword'), language).toContain('if');
      expect(of('string'), language).toContain('text');
      expect(of('comment'), language).toContain('note');
    }
  });

  describe('a heredoc', () => {
    /** Shell before and after a file that the script writes. */
    const writes = (file: string, delimiter: string, body: string) =>
      `#!/bin/bash\nif true; then echo "before"; fi # first\ncat > ${file} <<'${delimiter}'\n${body}${delimiter}\nif true; then echo "after"; fi # last\n`;
    const painted = async (script: string) => {
      const plain = blocks(script, 'text');
      const pieces = paint(plain, (await spansOf(script, by('/usr/bin/bash')))!)!;
      expect(shown(pieces)).toBe(shown(plain));
      return pieces.flat().map(({ text, kind }) => [kind, text.trim()]);
    };
    const SHELL = [
      ['keyword', 'if'], ['string', '"before"'], ['comment', '# first'],
      ['keyword', 'fi'], ['string', '"after"'], ['comment', '# last'],
    ];

    it('has the colours of the Python in it, and the shell around it its own', async () => {
      const body = '#!/usr/bin/env python3\n# Reads the sensor\nimport sys\n\ndef main() -> int:\n    print("ready")\n    return 0\n';
      const pieces = await painted(writes('/usr/local/bin/tool', 'PYEOF', body));
      for (const piece of [
        ...SHELL,
        ['comment', '# Reads the sensor'], ['keyword', 'import'], ['keyword', 'def'], ['function', 'main'],
        ['type', 'int'], ['string', '"ready"'], ['keyword', 'return'], ['number', '0'],
      ]) expect(pieces).toContainEqual(piece);
    });

    it('looks like a string when the app is without its grammar or its language is unknown', async () => {
      const cases: [string, string, string][] = [
        ['/etc/app.yaml', 'EOF', '# note\nport: 80\nname: "x"\n'],
        ['/etc/app.toml', 'TOML', '# note\nport = 80\nname = "x"\n'],
        ['/srv/index.html', 'EOF', '<!-- note -->\n<b class="x">80</b>\n'],
        ['/srv/a.patch', 'EOF', '--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n'],
        // Their grammars are there, but not those inside them.
        ['/srv/index.php', 'EOF', '<?php echo "x"; // note ?>\n'],
        ['/srv/a.md', 'EOF', '# Title\n\n**x** `y`\n'],
        ['/etc/udev/rules.d/70-sensor.rules', 'UDEVEOF', '# note\nSUBSYSTEM=="usb", MODE="0660"\n'],
      ];
      for (const [file, delimiter, body] of cases) {
        const pieces = await painted(writes(file, delimiter, body));
        for (const piece of SHELL) expect(pieces, file).toContainEqual(piece);
        for (const line of body.split('\n').filter(Boolean)) expect(pieces, file).toContainEqual(['string', line]);
      }
    });
  });

  it('leaves a script of very many pieces plain', async () => {
    expect(await spansOf('#!/bin/bash\n' + 'a;"b";\n'.repeat(14_000), by('/usr/bin/bash'))).toBeNull();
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
