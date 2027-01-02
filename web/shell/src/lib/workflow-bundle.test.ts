import { afterEach, describe, expect, it, vi } from 'vitest';
import contract from '../../../../testdata/proto/contract-tests/flow_template_import_v1.json';
import armory from '../../../../testdata/proto/contract-tests/armory_workflows_v1.json';
import { parseCatalog, parseWorkflowAnswer, type CatalogWorkflow } from './app-catalog';
import { loadBundle, readBundle, safeLinkUrl } from './workflow-bundle';
import { canonical, digestOf, publish, purchases } from './workflow.fixture';

const bytes = (text: string) => new TextEncoder().encode(text);
const base = contract.bundles.find((b) => b.id === 'release-approval')!.bundle;

/** The bundle with `value` at `path`, or without it. */
function changed({ path, value }: { path: (string | number)[]; value?: unknown }) {
  const copy = structuredClone(base) as any;
  const parent = path.slice(0, -1).reduce((at, key) => at[key], copy);
  if (value === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = value;
  return copy;
}

describe('Catalog.workflows', () => {
  const catalog = (workflows: unknown, apps: unknown[] = []) => parseCatalog({ schema_version: 1, updated_at: '2027-01-02T00:00:00Z', apps, workflows });

  it('reads every published entry of the contract, with nothing to warn about', () => {
    for (const { id, published } of armory.entries) {
      const { catalog: read, workflowWarnings } = catalog([published]);
      expect(workflowWarnings, id).toEqual([]);
      expect(read.workflows[0], id).toMatchObject({ entry_digest: published.entry_digest, bundle_digest: published.bundle_digest, version: published.version, author: published.author });
      expect(read.workflows[0]!.preview_assets ?? [], id).toHaveLength((published as { preview_assets?: unknown[] }).preview_assets?.length ?? 0);
    }
    for (const { id, body } of armory.catalogs) {
      const read = parseCatalog(body);
      expect([read.warnings, read.workflowWarnings], id).toEqual([[], []]);
      expect(read.catalog.workflows, id).toHaveLength((body as { workflows?: unknown[] }).workflows?.length ?? 0);
      // The apps are the same as without the list.
      expect(read.catalog.apps, id).toEqual(parseCatalog({ ...body, workflows: undefined }).catalog.apps);
    }
    const one = armory.responses.find((r) => r.type.endsWith('.GetCatalogWorkflowResponse'))!;
    expect(parseWorkflowAnswer(one.body)?.id).toBe('release-approval');
    expect(parseWorkflowAnswer({ workflow: {} })).toBeNull();
  });

  it('leaves out only the entries that break the contract', () => {
    const { entry } = publish(purchases());
    const wrong: Record<string, unknown>[] = [
      { entry_digest: undefined }, { entry_digest: 'sha256:ABC' }, { bundle_digest: '' }, { bundle_size_bytes: 0 }, { bundle_size_bytes: 524289 },
      { bundle_size_bytes: 1.5 }, { bundle_url: '//evil.example/x' }, { bundle_url: 'http://a.example/x' }, { bundle_url: 'https://me:pw@a.example/x' },
      { bundle_url: '/x?y' }, { bundle_url: '/x#y' }, { bundle_url: '/\\evil.example' }, { bundle_url: 'javascript:alert(1)' }, { name: 'Not A Slug' },
      { label: 'Pur\u202Echases' }, { author: null }, { version: 3 }, { repo_url: 'javascript:alert(1)' },
      { preview_assets: [{ digest: entry.bundle_digest, media_type: 'image/svg+xml', url: '/a.svg' }] },
    ];
    const read = catalog([...wrong.map((over, i) => ({ ...entry, id: `w${i}`, ...over })), entry, entry, 'text']);
    expect(read.catalog.workflows.map((w) => w.id)).toEqual(['purchases']);
    expect(read.workflowWarnings).toHaveLength(wrong.length + 2);
    expect(read.warnings).toEqual([]);
    expect(read.skipped).toEqual([]);
    expect(catalog({}).workflowWarnings).toEqual(['workflows: must be a list']);
  });
});

describe('readBundle', () => {
  it('reads the bundles of the contract', () => {
    for (const { id, canonical: file, bundle } of contract.bundles) expect(readBundle(bytes(file)).key, id).toBe(bundle.key);
  });

  it('refuses every file that is not in the one form', () => {
    for (const { id, bytes: file } of contract.refused_bytes) expect(() => readBundle(bytes(file)), id).toThrow();
  });

  it('refuses what the page could not show or name, and leaves the other rules to Flow', () => {
    const accepted = contract.invalid_bundles.filter((c) => {
      try {
        readBundle(bytes(canonical(changed(c as never))));
        return true;
      } catch {
        return false;
      }
    });
    // None of these hides anything from the page; Flow refuses them when they are added.
    expect(accepted.map((c) => c.id)).toEqual([
      'key-like-an-id', 'gate-subject-of-one-fort', 'unused-slot', 'optional-role', 'guard-names-a-person', 'guard-names-a-milestone',
      'guard-too-long', 'hook-promotes-a-release', 'hook-of-an-unknown-adapter', 'hook-with-a-field-of-another', 'go-template',
      'rule-trigger-of-the-fort', 'rule-sets-a-target', 'card-of-an-unknown-answer', 'unknown-view', 'unknown-block', 'example-of-another-type',
      'example-with-an-unknown-option', 'example-with-an-unknown-field', 'screen-with-a-blank-name', 'screen-with-a-long-name',
      'item-screen-with-two-items', 'form-screen-without-an-item',
    ]);
  });

  it('refuses invisible text and links that are not plain https', () => {
    const at = (path: (string | number)[], value: string) => () => readBundle(bytes(canonical(changed({ path, value }))));
    for (const hidden of ['\u200B', '\u202E', '\u0007', '\u{E0041}']) {
      expect(at(['starter_rules', 0, 'actions', 0, 'wake', 'prompt'], `Look${hidden}`)).toThrow('invisible');
      expect(at(['starter_rules', 1, 'vars', 'team'], `Release${hidden}`)).toThrow('invisible');
    }
    expect(at(['starter_rules', 0, 'actions', 0, 'wake', 'prompt'], 'Two\nlines ❤️')).not.toThrow();
    for (const url of ['http://a.example', 'javascript:alert(1)', 'https:a.example', 'https://u:p@a.example', 'https://a.example\\b', '//a.example', 'https://']) {
      expect(safeLinkUrl(url), url).toBeUndefined();
    }
    expect(safeLinkUrl('https://a.example/b?c#d')).toBe('https://a.example/b?c#d');
  });
});

describe('loadBundle', () => {
  afterEach(() => vi.unstubAllGlobals());
  const { file, entry } = publish(purchases());
  const workflow = entry as unknown as CatalogWorkflow;
  const serve = (body: string, status = 200) => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, { status }));
    vi.stubGlobal('fetch', fetched);
    return fetched;
  };

  it('takes the published bytes from the catalog’s host, without credentials or redirects', async () => {
    const fetched = serve(file);
    expect((await loadBundle(workflow, 'https://store.example/a/catalog.json')).name).toBe('Purchases');
    expect(fetched.mock.calls[0]![0]).toBe('https://store.example/workflows/purchases.json');
    expect(fetched.mock.calls[0]![1]).toMatchObject({ credentials: 'omit', redirect: 'error' });
  });

  it('refuses any other bytes, and tells a failed download from a broken file', async () => {
    serve(file.replace('Never order', 'Always order'));
    await expect(loadBundle(workflow, 'https://store.example/')).rejects.toMatchObject({ broken: true });
    serve(file.replace('two shops', 'six shops'));
    await expect(loadBundle(workflow, 'https://store.example/')).rejects.toMatchObject({ broken: true });
    serve('', 503);
    await expect(loadBundle(workflow, 'https://store.example/')).rejects.toMatchObject({ broken: false });
    // The right digest doesn't make a wrong file right.
    const odd = `${file} `;
    serve(odd);
    await expect(loadBundle({ ...workflow, bundle_digest: digestOf(odd), bundle_size_bytes: bytes(odd).length }, 'https://store.example/')).rejects.toMatchObject({ broken: true });
  });
});
