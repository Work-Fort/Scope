// SPDX-License-Identifier: Apache-2.0
import ts from 'typescript-6'; // TypeScript 7 has no JavaScript API
import { describe, expect, it } from 'vitest';

// User-facing copy has no em-dashes: use a period, comma or colon. Comments may have them.
const EM_DASH = /\u2014|&mdash;|&#0*8212;|&#x0*2014;/i;

// Read from disk: Vitest empties CSS files that a test imports, also with `?raw`.
const FILES = ts.sys
  .readDirectory('src', ['.ts', '.tsx', '.mjs', '.css'])
  .filter((file) => !/\.test\.tsx?$/.test(file));

/** `file:line: text` for each string, template or JSX text with an em-dash, written directly or escaped. */
function emDashes(file: string, source: string): string[] {
  const found: string[] = [];
  const report = (line: number, text: string) => found.push(`${file}:${line}: ${text.trim()}`);
  if (file.endsWith('.css')) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ''));
    code.split('\n').forEach((text, i) => {
      if (EM_DASH.test(text) || /\\0{0,2}2014(?![0-9a-f])/i.test(text)) report(i + 1, text);
    });
    return found;
  }
  const root = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) && EM_DASH.test(node.text)) {
      report(root.getLineAndCharacterOfPosition(node.getStart()).line + 1, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

describe('UI copy', () => {
  it('has no em-dashes in any string or JSX text', () => {
    for (const type of ['.ts', '.tsx', '.mjs', '.css']) expect(FILES.some((file) => file.endsWith(type))).toBe(true);
    expect(FILES.flatMap((file) => emDashes(file, ts.sys.readFile(file)!))).toEqual([]);
  });

  it.each([
    ['string', 'a.ts', "const a = 'x \u2014 y';"],
    ['escaped string', 'a.ts', "const a = 'x \\u2014 y';"],
    ['template', 'a.ts', 'const a = `x \u2014 y`;'],
    ['template with values', 'a.ts', 'const a = `${b} x ${c} \u2014 y`;'],
    ['JSX text', 'a.tsx', 'const a = <p>x \u2014 y</p>;'],
    ['JSX entity', 'a.tsx', 'const a = <p>x &mdash; y</p>;'],
    ['JSX attribute', 'a.tsx', 'const a = <p title="x \u2014 y" />;'],
    ['CSS content', 'a.css', 'p::before { content: "\\2014"; }'],
  ])('finds an em-dash in a %s', (_kind, file, source) => {
    expect(emDashes(file, source)).toHaveLength(1);
  });

  it.each([
    ['a.ts', "// x \u2014 y\n/** x \u2014 y */\nconst a = 'x'; // \u2014"],
    ['a.tsx', 'const a = <p>{/* x \u2014 y */}</p>;'],
    ['a.css', '/* x \u2014 y */\np { color: red; }'],
  ])('allows em-dashes in comments (%s)', (file, source) => {
    expect(emDashes(file, source)).toEqual([]);
  });
});
