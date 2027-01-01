// SPDX-License-Identifier: Apache-2.0
/**
 * Voidable's components look the way Voidable ships them (#workfort-design#594).
 * The shell's stylesheets may place a `void-*` element on the page (grid, flex,
 * size, margin) and set its public component tokens (`--void-rows-label-width`).
 * They may not restyle it, use Voidable's private `--_void-*` variables, or
 * change the theme's colours for a part of the page.
 */
import ts from 'typescript-6'; // TypeScript 7 has no JavaScript API
import { describe, expect, it } from 'vitest';

// Read from disk: Vitest empties CSS files that a test imports, also with `?raw`.
const read = (extension: string) =>
  Object.fromEntries(
    ts.sys
      .readDirectory('src', [extension])
      .filter((file) => !file.includes('.test.'))
      .map((file) => [file, ts.sys.readFile(file)!]),
  );
const STYLES = read('.css');
const MARKUP = read('.tsx');

/** What a component looks like, as opposed to where it is. */
const VISUAL =
  /^(background|border|outline|box-shadow|color$|fill$|stroke|font|letter-spacing|line-height|text-(decoration|transform|shadow)|opacity$|filter$|backdrop-filter$|mask|appearance$)/;
const PRIVATE = /--_void-[\w-]+/g;
interface Rule { selector: string; property: string; value: string }

/** Every declaration with its full selector, also of nested rules and in at-rules. */
function declarations(css: string): Rule[] {
  const found: Rule[] = [];
  const open: string[] = [];
  let text = '';
  const flush = () => {
    const at = text.indexOf(':');
    const selector = open
      .filter((s) => !s.startsWith('@'))
      .reduce((outer, inner) => (inner.includes('&') ? inner.replaceAll('&', outer) : `${outer} ${inner}`.trim()), '');
    if (at > 0) found.push({ selector, property: text.slice(0, at).trim(), value: text.slice(at + 1).trim() });
    text = '';
  };
  for (const c of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (c === '{') {
      open.push(text.trim().replace(/\s+/g, ' '));
      text = '';
    } else if (c === '}') {
      flush();
      open.pop();
    } else if (c === ';') flush();
    else text += c;
  }
  return found;
}

/** The classes the shell's markup puts on `void-*` elements. */
function voidClasses(tsx: string): string[] {
  const tags = tsx.matchAll(/<void-[a-z-]+\b(?:[^<>]|=>)*?\bclass=(?:"([^"]*)"|\{([^\n]*)\})/g);
  return [...tags].flatMap(([, plain, code]) =>
    plain !== undefined ? plain.split(/\s+/) : [...code.matchAll(/'([\w\s-]+)'/g)].flatMap((m) => m[1].split(/\s+/)));
}

/** What is wrong with a stylesheet. `classes` are the ones on `void-*` elements. */
function overrides(css: string, classes: ReadonlySet<string> = new Set()): string[] {
  return declarations(css).flatMap(({ selector, property, value }) => {
    const line = `${selector} { ${property}: ${value} }`;
    if (`${property} ${value}`.match(PRIVATE)) return [`private variable: ${line}`];
    if (/^--void-color-/.test(property)) return [`theme colour: ${line}`];
    if (!VISUAL.test(property)) return [];
    // The last part of each selector is the element that gets the style.
    const restyled = selector.split(/,(?![^(]*\))/).some((one) => {
      const target = one.trim().replace(/\s*[>+~]\s*/g, ' ').split(/\s+(?![^(]*\))/).at(-1) ?? '';
      const withoutArgs = target.replace(/\[[^\]]*\]/g, '');
      return (
        /::part\(/.test(target) ||
        /(^|[(,\s])void-[a-z]/.test(withoutArgs) ||
        [...withoutArgs.matchAll(/\.([\w-]+)/g)].some(([, name]) => classes.has(name))
      );
    });
    return restyled ? [`restyles Voidable: ${line}`] : [];
  });
}

describe('stock Voidable', () => {
  const classes = new Set(Object.values(MARKUP).flatMap(voidClasses));

  it('finds the stylesheets and the classes on Voidable elements', () => {
    expect(STYLES['src/global.css']).toContain('.shell-layout');
    expect([...classes]).toEqual(expect.arrayContaining(['notification-bell', 'settings', 'shell-nav']));
  });

  it.each(Object.keys(STYLES))('%s does not restyle Voidable components', (file) => {
    expect(overrides(STYLES[file], classes)).toEqual([]);
  });

  it.each([
    ['a colour on a component', '.x void-button { color: red; }'],
    ['a background in a media query', '@media (width > 1px) { .x > void-alert { background: red; } }'],
    ['a border', 'void-card { border-inline-start: 4px solid red; }'],
    ['a hidden focus ring', '.x void-deck-item:focus-visible { outline: none; }'],
    ['a pseudo-element', '.x void-tabs::before { background: red; }'],
    ['a shadow part', '.x::part(surface) { background: red; }'],
    ['one selector of a list', '.x, .y void-badge[color="info"] { font-weight: 700; }'],
    ['a list in :is()', '.x > :is(void-tabs, .y) { background: red; }'],
    ['a nested state', '.x > void-button { &:hover { background: red; } }'],
    ['a class on a component', '.on-void { color: red; }'],
    ['a private variable read', '.x { color: var(--_void-tone); }'],
    ['a private variable set', '.x { --_void-tone: red; }'],
    ['a theme colour changed for a part of the page', '.x { --void-color-accent: red; }'],
  ])('catches %s', (_what, css) => {
    expect(overrides(css, new Set(['on-void']))).toHaveLength(1);
  });

  it.each([
    ['placing a component', '.x > void-button { align-self: flex-end; margin-top: 1rem; flex: none; }'],
    ['the shell’s own elements', '.x { background: var(--void-color-bg); color: var(--void-color-text); }'],
    ['own content inside a component', '.x void-alert .own { color: red; }'],
    ['a public token of a component', '.x { --void-rows-label-width: 10rem; }'],
  ])('allows %s', (_what, css) => {
    expect(overrides(css)).toEqual([]);
  });
});
