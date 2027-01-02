import { describe, expect, it } from 'vitest';
import { plainText } from './plain-text';

describe('plainText', () => {
  it.each([
    ['**Two certificate approvals** for the _new_ agents', 'Two certificate approvals for the new agents'],
    ['***all*** of **bold with *more* inside** and ~~old~~', 'all of bold with more inside and old'],
    ['Run `mise run ci` in ``a ` b``', 'Run mise run ci in a ` b'],
    ['See [the log](https://example.com/a_(b)) and ![a picture](x.png)', 'See the log and a picture'],
    ['<https://example.com/a>', 'https://example.com/a'],
    ['## Title\n\n- one\n- [ ] two\n> three\n\n---\n1. four', 'Title one two three 1. four'],
    ['```sh\nls **/*.ts\n```\ndone', 'ls **/*.ts done'],
    ['| a | b |\n| --- | --- |', '| a | b |'],
    ['\\*not bold\\*', '*not bold*'],
    ['`**kept**`', '**kept**'],
  ])('%j reads %j', (markdown, text) => expect(plainText(markdown)).toBe(text));

  it.each([
    'snake_case_name and __init__x',
    '2 * 3 * 4',
    'Mention in #human-needed: C# is fine',
    'a < b > c',
    'Backup failed [1]',
    'x ** y',
    '',
  ])('leaves %j as it is', (text) => expect(plainText(text)).toBe(text));

  it.each([
    ['Approvals for the new **Sentin', 'Approvals for the new…'],
    ['Approvals for the new **Sentinel (Dev…', 'Approvals for the new Sentinel…'],
    ['**Done:** now run `mise ru...', 'Done: now run mise…'],
    ['Now **it is finished.', 'Now it is finished.'],
  ])('a text cut inside a sign, %j, ends in a whole word', (markdown, text) => expect(plainText(markdown)).toBe(text));
});
