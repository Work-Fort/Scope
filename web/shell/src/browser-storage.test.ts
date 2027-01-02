// SPDX-License-Identifier: Apache-2.0
/**
 * Nothing of the shell or the Chrome extension is kept in the browser (#workfort-product#881):
 * settings go to the server's or the app's database (`lib/shell-storage.ts`). This reads
 * their source, comments too. `test-setup.ts` traps the same globals in every unit test, and
 * `e2e/browser-storage.spec.ts` looks at what a real browser has after using the shell.
 */
import ts from 'typescript-6'; // TypeScript 7 has no JavaScript API
import { describe, expect, it } from 'vitest';

const SOURCES = ['.', '../../extensions/chrome', '../../android/app/src/main'];
const TYPES = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.html', '.kt', '.java'];
/** Not part of any program: tests, and the verifier that drives the shell from outside. */
const SKIP = /(?:^|\/)(?:node_modules|dist|build|e2e|test|verifier|playwright-report|test-results)\/|\.(?:test|fixture)\.tsx?$|(?:^|\/)test-[^/]*\.tsx?$/;

const BANNED = [
  /\b(?:localStorage|sessionStorage|indexedDB|cookieStore)\b/,
  /\b(?:window|self|globalThis)\s*(?:\?\.|\.|\[\s*['"`])\s*caches\b/,
  // The word alone is also English.
  /(?<![\w.$'"`-])caches\s*(?:\?\.|\.(?=\w)|\[)/,
  /\bdocument\s*(?:\?\.|\.|\[\s*['"`])\s*cookie\b/,
];

const uses = (text: string): string[] =>
  text.split('\n').flatMap((line, i) => (BANNED.some((b) => b.test(line)) ? [`${i + 1}: ${line.trim().slice(0, 120)}`] : []));

const files = (dir: string): string[] =>
  ts.sys.readDirectory(dir, TYPES, ['**/node_modules', '**/dist', '**/build']).filter((file) => !SKIP.test(file));

describe('Browser storage', () => {
  it('is used nowhere', () => {
    const found = SOURCES.map((dir) => [dir, files(dir)] as const);
    for (const [dir, list] of found) expect(list.length, `sources in ${dir}`).toBeGreaterThan(5);
    expect(found.flatMap(([, list]) => list)).toEqual(expect.arrayContaining([expect.stringMatching(/(^|\/)index\.html$/), expect.stringMatching(/src\/lib\/shell-storage\.ts$/)]));
    const bad = found.flatMap(([, list]) => list.flatMap((f) => uses(ts.sys.readFile(f)!).map((u) => `${f}:${u}`)));
    expect(bad).toEqual([]);
  });

  it.each([
    "localStorage.getItem('x')", 'window.sessionStorage?.clear()', "globalThis['localStorage']", 'const { indexedDB } = window;',
    "await caches.open('v1')", 'caches?.keys()', 'self.caches', "window['caches']", "document.cookie = 'a=b'", 'document?.cookie', "document['cookie']", 'cookieStore.get("x")',
  ])('would be noticed: %s', (line) => expect(uses(line)).toHaveLength(1));

  it.each(['// It caches the answer.', "it('caches by build', f)", 'this.caches.clear()', "h.get('Cookie')", 'documentCookie'])(
    'is not confused with %s', (line) => expect(uses(line)).toEqual([]));

  it('fails the test that reaches it', () => {
    for (const name of ['localStorage', 'sessionStorage', 'indexedDB', 'caches', 'cookieStore']) {
      const get = Object.getOwnPropertyDescriptor(globalThis, name)?.get;
      expect(get, name).toBeTypeOf('function');
      expect(get!.toString()).toContain('reached.push');
    }
    expect(Object.getOwnPropertyDescriptor(document, 'cookie')?.set).toBeTypeOf('function');
  });
});
