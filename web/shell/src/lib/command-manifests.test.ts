import { describe, expect, it } from 'vitest';
import {
  MANIFEST_MAX_COMMANDS,
  isSafeCommandsPath,
  isSafeServicePath,
  joinUnder,
  parseCommandManifest,
  readLimitedJson,
  substituteArg,
} from './command-manifests';

const md = (extra: Record<string, unknown> = {}) => ({
  name: 'status',
  description: 'Show status',
  action: { kind: 'markdown', body: 'All good' },
  ...extra,
});

const one = (entry: unknown) => parseCommandManifest({ version: 1, commands: [entry] });

describe('isSafeServicePath', () => {
  it.each(['/v1/commands', '/ui/commands.json', '/a-b_c/d.e', '/'])('accepts %s', (p) => {
    expect(isSafeServicePath(p)).toBe(true);
  });

  it.each([
    ['no leading slash', 'v1/commands'],
    ['empty', ''],
    ['not a string', 42],
    ['double slash', '/v1//commands'],
    ['protocol-relative', '//evil.example/x'],
    ['backslash', '/v1\\commands'],
    ['dot segment', '/v1/./commands'],
    ['dot-dot segment', '/v1/../admin'],
    ['trailing dot-dot', '/v1/..'],
    ['scheme', '/http://evil.example'],
    ['control char', '/v1/\ncommands'],
    ['DEL', '/v1/\u007fx'],
    ['encoded dot', '/v1/%2e%2e/admin'],
    ['encoded dot upper', '/v1/%2E%2E/admin'],
    ['encoded slash', '/v1%2fadmin'],
    ['encoded slash upper', '/v1%2Fadmin'],
    ['encoded backslash', '/v1%5cadmin'],
    ['encoded backslash upper', '/v1%5Cadmin'],
    ['query without allowQuery', '/v1/commands?x=1'],
    ['fragment without allowQuery', '/v1/commands#x'],
    ['brace', '/v1/{other}'],
    ['arg without allowArg', '/v1/{arg}'],
  ])('rejects %s', (_label, p) => {
    expect(isSafeServicePath(p)).toBe(false);
  });

  it('allows a query and {arg} when asked, checking segments before the query', () => {
    expect(isSafeServicePath('/items/{arg}?q={arg}', { allowQuery: true, allowArg: true })).toBe(true);
    expect(isSafeServicePath('/search?q=..', { allowQuery: true })).toBe(true);
    expect(isSafeServicePath('/../x?q=1', { allowQuery: true })).toBe(false);
    expect(isSafeServicePath('/x?next=//evil', { allowQuery: true })).toBe(false);
    expect(isSafeServicePath('/x/{args}', { allowArg: true })).toBe(false);
  });
});

describe('isSafeCommandsPath', () => {
  it('rejects query, fragment and paths over 256 bytes', () => {
    expect(isSafeCommandsPath('/v1/commands')).toBe(true);
    expect(isSafeCommandsPath('/v1/commands?x')).toBe(false);
    expect(isSafeCommandsPath('/v1/commands#x')).toBe(false);
    expect(isSafeCommandsPath(`/${'a'.repeat(255)}`)).toBe(true);
    expect(isSafeCommandsPath(`/${'a'.repeat(256)}`)).toBe(false);
    expect(isSafeCommandsPath(undefined)).toBe(false);
    expect(isSafeCommandsPath('/v1/{arg}')).toBe(false);
  });
});

describe('substituteArg', () => {
  it('URI-encodes the argument so it stays inside one segment', () => {
    expect(substituteArg('/items/{arg}', 'a b/c')).toBe('/items/a%20b%2Fc');
    expect(substituteArg('/items/{arg}?q={arg}', 'x')).toBe('/items/x?q=x');
    expect(substituteArg('/items/{arg}', '%2e%2e')).toBe('/items/%252e%252e');
  });

  it('rejects . and .. segments and empty segments produced by substitution', () => {
    expect(substituteArg('/items/{arg}', '..')).toBeNull();
    expect(substituteArg('/items/{arg}', '.')).toBeNull();
    expect(substituteArg('/items/{arg}/x', '..')).toBeNull();
    expect(substituteArg('/items/{arg}/x', '')).toBeNull();
    // In the query, dots are harmless.
    expect(substituteArg('/search?q={arg}', '..')).toBe('/search?q=..');
    // Not a whole segment: fine.
    expect(substituteArg('/items/v{arg}', '..')).toBe('/items/v..');
  });
});

describe('joinUnder', () => {
  it('keeps the URL strictly under the prefix', () => {
    expect(joinUnder('/forts/home/flow', '/work-items/wi_1')).toBe('/forts/home/flow/work-items/wi_1');
    expect(joinUnder('/forts/home/flow', '/')).toBe('/forts/home/flow/');
    expect(joinUnder('/forts/home/flow', '/x?q=1')).toBe('/forts/home/flow/x?q=1');
    expect(joinUnder('/forts/home/flow', '/../admin')).toBeNull();
    expect(joinUnder('/forts/home/flow', '/%2e%2e/admin')).toBeNull();
    expect(joinUnder('/forts/home/flow', '/./x')).toBeNull();
    expect(joinUnder('/forts/home/flow', 'evil')).toBeNull();
    expect(joinUnder('/forts/home/api/flow', '')).toBeNull();
  });
});

describe('parseCommandManifest', () => {
  it('parses a full manifest', () => {
    const res = parseCommandManifest({
      version: 1,
      commands: [
        {
          name: 'board',
          aliases: ['b', 'kanban', 'b'],
          description: '  Open the board  ',
          usage: '/board [project]',
          arg_placeholder: 'project',
          requires_arg: false,
          shareable: true,
          action: { kind: 'navigate', route: '/boards/{arg}', empty_route: '/boards' },
        },
        md({ name: 'note', shareable: false, action: { kind: 'markdown', endpoint: '/v1/notes/{arg}', title: 'Note' } }),
      ],
    });
    expect(res.errors).toEqual([]);
    expect(res.commands).toEqual([
      {
        name: 'board',
        aliases: ['b', 'kanban'],
        description: 'Open the board',
        usage: '/board [project]',
        argPlaceholder: 'project',
        requiresArg: false,
        shareable: false, // navigate is never shareable
        action: { kind: 'navigate', route: '/boards/{arg}', emptyRoute: '/boards' },
      },
      {
        name: 'note',
        aliases: [],
        description: 'Show status',
        requiresArg: false,
        shareable: false,
        action: { kind: 'markdown', endpoint: '/v1/notes/{arg}', title: 'Note' },
      },
    ]);
  });

  it('defaults markdown to shareable and requires_arg to false', () => {
    expect(one(md()).commands[0]).toMatchObject({ shareable: true, requiresArg: false });
  });

  it.each([
    ['not an object', null],
    ['leading slash', md({ name: '/status' })],
    ['colon', md({ name: 'flow:status' })],
    ['uppercase', md({ name: 'Status' })],
    ['leading digit', md({ name: '1status' })],
    ['too long', md({ name: `a${'b'.repeat(32)}` })],
    ['aliases not a list', md({ aliases: 'x' })],
    ['too many aliases', md({ aliases: ['a', 'b', 'c', 'd', 'e'] })],
    ['bad alias', md({ aliases: ['ok', 'Bad'] })],
    ['missing description', md({ description: undefined })],
    ['blank description', md({ description: '   ' })],
    ['long description', md({ description: 'x'.repeat(121) })],
    ['long usage', md({ usage: 'x'.repeat(121) })],
    ['long placeholder', md({ arg_placeholder: 'x'.repeat(61) })],
    ['requires_arg not boolean', md({ requires_arg: 'yes' })],
    ['shareable not boolean', md({ shareable: 1 })],
    ['no action', md({ action: undefined })],
    ['unknown kind', md({ action: { kind: 'a2ui' } })],
    ['mutating kind', md({ action: { kind: 'post', endpoint: '/x' } })],
    ['body and endpoint', md({ action: { kind: 'markdown', body: 'x', endpoint: '/x' } })],
    ['neither body nor endpoint', md({ action: { kind: 'markdown' } })],
    ['empty body', md({ action: { kind: 'markdown', body: '  ' } })],
    ['body over 16 KiB', md({ action: { kind: 'markdown', body: 'x'.repeat(16 * 1024 + 1) } })],
    ['long title', md({ action: { kind: 'markdown', body: 'x', title: 't'.repeat(121) } })],
    ['unsafe endpoint', md({ action: { kind: 'markdown', endpoint: '/v1/../admin' } })],
    ['encoded endpoint', md({ action: { kind: 'markdown', endpoint: '/v1/%2E%2E/admin' } })],
    ['absolute endpoint', md({ action: { kind: 'markdown', endpoint: 'https://evil.example/x' } })],
    ['unsafe route', md({ action: { kind: 'navigate', route: '//evil.example' } })],
    ['route backslash', md({ action: { kind: 'navigate', route: '/a\\b' } })],
    ['route encoded slash', md({ action: { kind: 'navigate', route: '/a%2fb' } })],
    ['empty_route with arg', md({ action: { kind: 'navigate', route: '/a/{arg}', empty_route: '/a/{arg}' } })],
    ['unsafe empty_route', md({ action: { kind: 'navigate', route: '/a/{arg}', empty_route: '/../a' } })],
  ])('skips an entry with %s', (_label, entry) => {
    const res = parseCommandManifest({ version: 1, commands: [entry, md({ name: 'ok' })] });
    expect(res.commands.map((c) => c.name)).toEqual(['ok']);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toMatch(/^commands\[0\]: /);
  });

  it('accepts a body of exactly 16 KiB', () => {
    expect(one(md({ action: { kind: 'markdown', body: 'x'.repeat(16 * 1024) } })).commands).toHaveLength(1);
  });

  it('keeps the first of duplicate names', () => {
    const res = parseCommandManifest({ version: 1, commands: [md({ description: 'first' }), md({ description: 'second' })] });
    expect(res.commands.map((c) => c.description)).toEqual(['first']);
    expect(res.errors).toEqual(['commands[1]: name "status" is used twice']);
  });

  it('reads at most 32 commands', () => {
    const commands = Array.from({ length: 40 }, (_, i) => md({ name: `c${i}` }));
    const res = parseCommandManifest({ version: 1, commands });
    expect(res.commands).toHaveLength(MANIFEST_MAX_COMMANDS);
    expect(res.commands.at(-1)?.name).toBe('c31');
    expect(res.errors[0]).toMatch(/first 32 of 40/);
  });

  it.each([
    ['not an object', []],
    ['missing version', { commands: [md()] }],
    ['version 2', { version: 2, commands: [md()] }],
    ['version string', { version: '1', commands: [md()] }],
    ['no commands', { version: 1 }],
    ['commands not a list', { version: 1, commands: {} }],
  ])('returns no commands for a manifest with %s', (_label, raw) => {
    const res = parseCommandManifest(raw);
    expect(res.commands).toEqual([]);
    expect(res.errors).toHaveLength(1);
  });
});

describe('readLimitedJson', () => {
  it('reads a body within the limit', async () => {
    expect(await readLimitedJson(new Response('{"a":1}'), 100)).toEqual({ a: 1 });
  });

  it('rejects bodies over the limit, by header or by size', async () => {
    await expect(readLimitedJson(new Response('{"a":1}', { headers: { 'content-length': '999' } }), 100)).rejects.toThrow(/larger/);
    await expect(readLimitedJson(new Response(JSON.stringify({ a: 'é'.repeat(60) })), 100)).rejects.toThrow(/larger/);
  });

  it('rejects invalid JSON', async () => {
    await expect(readLimitedJson(new Response('nope'), 100)).rejects.toThrow();
  });
});
