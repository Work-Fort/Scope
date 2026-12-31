import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CATALOG_TAGS_MAX,
  CATALOG_URL_STORAGE_KEY,
  CatalogError,
  CatalogFetchError,
  DEFAULT_CATALOG_URL,
  appTags,
  compareVersions,
  compatibilityIssueText,
  compatibilityIssues,
  fetchCatalog,
  getCatalogUrl,
  isPinnedImage,
  parseCatalog,
  parseCatalogCommands,
  parseCatalogTags,
  setCatalogUrl,
  tagPopularity,
} from './app-catalog';
import { exampleApp } from './app-catalog.fixture';

const catalog = (apps: unknown[]) => ({ schema_version: 1, updated_at: '2026-12-18T00:00:00Z', apps });

describe('parseCatalog', () => {
  it('reads the documented example entry', () => {
    const { catalog: c, warnings } = parseCatalog(catalog([exampleApp()]));
    expect(warnings).toEqual([]);
    expect(c.apps).toHaveLength(1);
    const app = c.apps[0];
    expect(app.name).toBe('example-app');
    expect(app.author).toEqual({ name: 'Example Org', url: 'https://example.org' });
    expect(app.container.volumes[1]).toMatchObject({ kind: 'bind', read_only: true, required: true });
    expect(app.container.env[3]).toMatchObject({ secret: true, generate: 'random32', required: true });
  });

  it('applies the contract defaults', () => {
    const raw = exampleApp();
    delete (raw.container as Record<string, unknown>).health_path;
    raw.container.volumes = [{ name: 'lib', mount_path: '/lib', kind: 'bind', description: 'x' }] as never;
    raw.container.env = [{ name: 'X', description: 'x' }] as never;
    const app = parseCatalog(catalog([raw])).catalog.apps[0];
    expect(app.container.health_path).toBe('/ui/health');
    expect(app.container.volumes[0]).toMatchObject({ read_only: false, required: true });
    expect(app.container.env[0]).toMatchObject({ required: false, secret: false });
    expect(app.container.env[0].generate).toBeUndefined();
    expect(app.icon_url).toBeUndefined();
  });

  it('reads the live empty catalog', () => {
    const { catalog: c, warnings } = parseCatalog({ schema_version: 1, updated_at: '2026-12-18T06:20:00Z', apps: [] });
    expect(c.apps).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('refuses a catalog of another schema version or shape', () => {
    expect(() => parseCatalog({ ...catalog([]), schema_version: 2 })).toThrow(CatalogError);
    expect(() => parseCatalog({ ...catalog([]), schema_version: 2 })).toThrow(
      'Unsupported catalog schema_version 2: this version of WorkFort reads version 1.',
    );
    expect(() => parseCatalog({ ...catalog([]), schema_version: '1' })).toThrow(CatalogError);
    expect(() => parseCatalog({ schema_version: 1, updated_at: 'nope', apps: [] })).toThrow(CatalogError);
    expect(() => parseCatalog({ schema_version: 1, updated_at: '2026-12-18T00:00:00Z' })).toThrow(CatalogError);
    expect(() => parseCatalog([])).toThrow(CatalogError);
  });

  it.each([
    ['a bad name', (a: any) => (a.name = 'Example_App')],
    ['a missing label', (a: any) => delete a.label],
    ['an unpinned image', (a: any) => (a.container.image = 'ghcr.io/x/y:latest')],
    ['an untagged image', (a: any) => (a.container.image = 'ghcr.io/x/y')],
    ['a bad volume kind', (a: any) => (a.container.volumes[0].kind = 'tmpfs')],
    ['a YAML-breaking volume name', (a: any) => (a.container.volumes[0].name = 'x: {}\nevil')],
    ['a volume name with a colon', (a: any) => (a.container.volumes[0].name = 'data:rw')],
    ['an uppercase volume name', (a: any) => (a.container.volumes[0].name = 'Data')],
    ['a volume name starting with a dash', (a: any) => (a.container.volumes[0].name = '-data')],
    ['a relative mount path', (a: any) => (a.container.volumes[0].mount_path = 'data')],
    ['an unknown generator', (a: any) => (a.container.env[3].generate = 'uuid')],
    ['a non-boolean secret', (a: any) => (a.container.env[3].secret = 'yes')],
    ['a bad port', (a: any) => (a.container.port = 70000)],
    ['no platforms', (a: any) => (a.container.platforms = [])],
    ['a javascript: icon', (a: any) => (a.icon_url = 'javascript:alert(1)')],
    ['a bad min version', (a: any) => (a.min_scope_version = 'latest')],
  ])('skips an app with %s and says why', (_what, mutate) => {
    const bad = exampleApp();
    mutate(bad);
    const good = { ...exampleApp(), id: 'other', name: 'other' };
    const { catalog: c, warnings } = parseCatalog(catalog([bad, good]));
    expect(c.apps.map((a) => a.name)).toEqual(['other']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^apps\[0\]/);
  });

  it('accepts volume names with underscores and dashes', () => {
    const raw = exampleApp();
    raw.container.volumes[0].name = 'app_data-2';
    expect(parseCatalog(catalog([raw])).catalog.apps[0].container.volumes[0].name).toBe('app_data-2');
  });

  it('skips repeated ids and names', () => {
    const { catalog: c, warnings } = parseCatalog(catalog([exampleApp(), exampleApp()]));
    expect(c.apps).toHaveLength(1);
    expect(warnings[0]).toMatch(/used twice/);
  });
});

describe('catalog commands preview', () => {
  it('is optional and backwards-compatible', () => {
    const { catalog: c, warnings } = parseCatalog(catalog([exampleApp(), { ...exampleApp(), id: 'b', name: 'b', commands: 'nope' }]));
    expect(warnings).toEqual([]);
    expect(c.apps.map((a) => 'commands' in a)).toEqual([false, false]);
  });

  it('keeps valid entries, skips invalid ones and caps at 16', () => {
    const { catalog: c } = parseCatalog(
      catalog([
        {
          ...exampleApp(),
          commands: [
            { name: 'ping', description: ' Ping a host ', usage: '/ping <host>' },
            { name: '/bad', description: 'leading slash' },
            { name: 'svc:bad', description: 'colon' },
            { name: 'nodesc' },
            { name: 'long', description: 'x'.repeat(121) },
            { name: 'usage', description: 'bad usage', usage: 5 },
            { name: 'ping', description: 'duplicate' },
            null,
            { name: 'status', description: 'Status', usage: null },
          ],
        },
      ]),
    );
    expect(c.apps[0].commands).toEqual([
      { name: 'ping', description: 'Ping a host', usage: '/ping <host>' },
      { name: 'status', description: 'Status' },
    ]);
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `c${i}`, description: `C${i}` }));
    expect(parseCatalogCommands(many)).toHaveLength(16);
    expect(parseCatalogCommands(undefined)).toEqual([]);
  });
});

describe('catalog tags', () => {
  it('is optional and backwards-compatible: no tags, or a bad list, keeps the app', () => {
    const { catalog: c, warnings } = parseCatalog(catalog([exampleApp(), { ...exampleApp(), id: 'b', name: 'b', tags: 'nope' }]));
    expect(warnings).toEqual([]);
    expect(c.apps.map((a) => 'tags' in a)).toEqual([false, false]);
  });

  it('silently ignores invalid entries and repeats', () => {
    const tags = ['chat', 5, '', '  ', null, { tag: 'x' }, ' files ', 'Chat', 'x'.repeat(41)];
    const { catalog: c, warnings } = parseCatalog(catalog([{ ...exampleApp(), tags }]));
    expect(warnings).toEqual([]);
    expect(c.apps[0].tags).toEqual(['chat', 'files']);
    expect(parseCatalogTags(Array.from({ length: 50 }, (_, i) => `t${i}`))).toHaveLength(CATALOG_TAGS_MAX);
  });

  it('orders the category first, then by popularity in the catalog, then alphabetically, each once', () => {
    const apps = [
      { category: 'communication', tags: ['search', 'files', 'Communication', 'agents'] },
      { category: 'productivity', tags: ['agents', 'agents'] },
      { category: 'agents' },
      { category: 'operations', tags: ['search'] },
      { category: 'zeta', tags: ['files'] },
    ];
    const popularity = tagPopularity(apps);
    expect(popularity.get('agents')).toBe(3);
    expect(popularity.get('communication')).toBe(1);
    expect(appTags(apps[0], popularity)).toEqual(['communication', 'agents', 'files', 'search']);
    // The category stays first even when another tag is more popular.
    expect(appTags(apps[1], popularity)).toEqual(['productivity', 'agents']);
    expect(appTags(apps[2], popularity)).toEqual(['agents']);
  });
});

describe('isPinnedImage', () => {
  it('accepts tags and digests, never latest', () => {
    expect(isPinnedImage('ghcr.io/a/b:0.1.0')).toBe(true);
    expect(isPinnedImage('localhost:5000/b:1')).toBe(true);
    expect(isPinnedImage(`ghcr.io/a/b@sha256:${'a'.repeat(64)}`)).toBe(true);
    expect(isPinnedImage('ghcr.io/a/b:latest')).toBe(false);
    expect(isPinnedImage('localhost:5000/b')).toBe(false);
    expect(isPinnedImage('b')).toBe(false);
  });

  it('accepts a tag with a digest only when both are valid', () => {
    const digest = `@sha256:${'a'.repeat(64)}`;
    for (const name of ['ghcr.io/a/b:0.1.0', 'localhost:5000/b:1', 'localhost:5000/b', 'ghcr.io/a/b:latest']) {
      expect(isPinnedImage(name + digest), name).toBe(true);
    }
    for (const name of ['', 'ghcr.io/a/', 'ghcr.io/a/b:', 'ghcr.io/a/b:-1', `b:1${digest}`]) {
      expect(isPinnedImage(name + digest), name).toBe(false);
    }
    for (const end of ['@', '@sha256:abc', `${digest}a`, digest.toUpperCase(), `@sha512:${'a'.repeat(64)}`]) {
      expect(isPinnedImage(`ghcr.io/a/b:0.1.0${end}`), end).toBe(false);
    }
  });
});

describe('versions', () => {
  it('compares semver with v prefixes, prereleases and git describe', () => {
    expect(compareVersions('v0.37.0', '0.37.0')).toBe(0);
    expect(compareVersions('0.36.9', '0.37.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareVersions('0.37.0-rc.1', '0.37.0')).toBeLessThan(0);
    expect(compareVersions('v0.37.0-5-gabc123', '0.37.0')).toBeGreaterThan(0);
    expect(compareVersions('dev', '0.37.0')).toBeNull();
  });

  it('reports what the app needs that this build lacks', () => {
    const app = { min_scope_version: '0.40.0', min_voidable_ui: '0.37.0' };
    expect(compatibilityIssues(app, { scope: 'v0.39.2', voidableUi: '0.37.0' })).toEqual([
      { kind: 'scope', required: '0.40.0', current: 'v0.39.2' },
    ]);
    expect(compatibilityIssues(app, { scope: 'v0.40.0', voidableUi: '0.36.1' })).toEqual([
      { kind: 'voidable-ui', required: '0.37.0', current: '0.36.1' },
    ]);
    expect(compatibilityIssues(app, { scope: 'dev', voidableUi: undefined })).toEqual([]);
    expect(compatibilityIssues({}, { scope: '0.1.0', voidableUi: '0.1.0' })).toEqual([]);
  });

  it('explains issues with the public product name', () => {
    expect(compatibilityIssueText({ kind: 'scope', required: '0.40.0', current: '0.39.2' })).toBe(
      'Needs WorkFort 0.40.0 or later (this is 0.39.2). Upgrade WorkFort to use it.',
    );
    expect(compatibilityIssueText({ kind: 'voidable-ui', required: '0.37.0', current: '0.36.1' })).toBe(
      'Needs @voidable/ui 0.37.0 or later (this version of WorkFort includes 0.36.1). Upgrade WorkFort to use it.',
    );
  });
});

describe('catalog URL', () => {
  afterEach(() => localStorage.clear());

  it('defaults, persists and resets', () => {
    expect(getCatalogUrl()).toBe(DEFAULT_CATALOG_URL);
    setCatalogUrl('https://apps.example.com/catalog.json');
    expect(getCatalogUrl()).toBe('https://apps.example.com/catalog.json');
    setCatalogUrl(DEFAULT_CATALOG_URL);
    expect(localStorage.getItem(CATALOG_URL_STORAGE_KEY)).toBeNull();
    localStorage.setItem(CATALOG_URL_STORAGE_KEY, 'file:///etc/passwd');
    expect(getCatalogUrl()).toBe(DEFAULT_CATALOG_URL);
  });
});

describe('fetchCatalog', () => {
  it('fetches from the browser without credentials', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(catalog([exampleApp()]))));
    const res = await fetchCatalog('https://docs.workfort.dev/catalog.json', f as typeof fetch);
    expect(res.catalog.apps).toHaveLength(1);
    expect(f).toHaveBeenCalledWith(
      'https://docs.workfort.dev/catalog.json',
      expect.objectContaining({ credentials: 'omit' }),
    );
  });

  it('turns failures into clear errors', async () => {
    const offline = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(fetchCatalog('https://x.test/c.json', offline as typeof fetch)).rejects.toMatchObject({ kind: 'offline' });
    const http = vi.fn(async () => new Response('nope', { status: 404 }));
    await expect(fetchCatalog('https://x.test/c.json', http as typeof fetch)).rejects.toThrow(/answered 404/);
    const junk = vi.fn(async () => new Response('<html>'));
    await expect(fetchCatalog('https://x.test/c.json', junk as typeof fetch)).rejects.toMatchObject({ kind: 'parse' });
    const v2 = vi.fn(async () => new Response(JSON.stringify({ ...catalog([]), schema_version: 2 })));
    await expect(fetchCatalog('https://x.test/c.json', v2 as typeof fetch)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(fetchCatalog('ftp://x.test/c.json', http as typeof fetch)).rejects.toBeInstanceOf(CatalogFetchError);
  });
});
