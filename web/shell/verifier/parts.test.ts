// SPDX-License-Identifier: Apache-2.0
import { deflateSync } from 'node:zlib';
import { VerificationCaseStatus } from '@workfort/proto';
import { describe, expect, it } from 'vitest';
import { isDigest } from './digest.ts';
import { readDeclaration } from './journeys.ts';
import { decodePng, difference, summary } from './png.ts';
import type { CheckResult } from './session.ts';
import { combine, definesVoidable, federated, satisfies, type PackageSample } from './shared.ts';
import { judge } from './verify.ts';

const files = (entries: Record<string, unknown>) =>
  new Map(Object.entries(entries).map(([path, v]) => [path, Buffer.from(typeof v === 'string' ? v : JSON.stringify(v))]));
const journey = { id: 'open', steps: [{ action: 'expect_visible', target: { text: 'Hello' } }] };

describe('mfe-verify.json', () => {
  it('reads journeys and fixtures', () => {
    const d = readDeclaration(files({
      'mfe-verify.json': { version: 1, journeys: [journey], fixtures: [{ path: '/v1/pools', file: 'pools.json' }] },
      'mfe-verify/fixtures/pools.json': '{"pools":[]}',
    }));
    expect(d.problem).toBeUndefined();
    expect(d.journeys).toEqual([journey]);
    expect(d.fixtures[0]).toMatchObject({ method: 'GET', path: '/v1/pools', status: 200, contentType: 'application/json' });
    expect(isDigest(d.journeysDigest) && isDigest(d.fixturesDigest)).toBe(true);
  });
  it('has no journeys digest without journeys', () => {
    expect(readDeclaration(files({ 'remoteEntry.js': '' }))).toEqual({ journeys: [], fixtures: [] });
    expect(readDeclaration(files({ 'mfe-verify.json': { version: 1, fixtures: [] } })).journeysDigest).toBeUndefined();
  });
  it.each([
    ['no JSON', '{'],
    ['another version', { version: 2 }],
    ['an unknown member, such as a claimed result', { version: 1, passed: true }],
    ['a step that runs code', { version: 1, journeys: [{ id: 'a', steps: [{ action: 'evaluate', script: '1' }] }] }],
    ['a journey that expects nothing', { version: 1, journeys: [{ id: 'a', steps: [{ action: 'open', route: '/' }] }] }],
    ['a route to another host', { version: 1, journeys: [{ id: 'a', steps: [{ action: 'open', route: '//evil.example' }, ...journey.steps] }] }],
    ['two journeys with one id', { version: 1, journeys: [journey, journey] }],
    ['too many journeys', { version: 1, journeys: Array.from({ length: 21 }, (_, i) => ({ ...journey, id: `j${i}` })) }],
    ['a fixture without its file', { version: 1, fixtures: [{ path: '/x', file: '../../etc/passwd' }] }],
  ])('refuses %s', (_, content) => {
    const d = readDeclaration(files({ 'mfe-verify.json': content }));
    expect(d.problem).toMatch(/^mfe-verify\.json: /);
    expect([d.journeys, d.fixtures]).toEqual([[], []]);
    // So that the report can't say that there were none.
    expect(isDigest(d.journeysDigest)).toBe(true);
  });
});

describe('judge', () => {
  const run = (status: CheckResult['status'], code = 'x'): CheckResult => ({
    status, measured: null, screenshots: [], problems: status === 'passed' ? [] : [{ code, message: code }],
  });
  const { PASSED, FAILED, INCONCLUSIVE } = VerificationCaseStatus;
  it.each([
    ['passes at once', [run('passed')], PASSED],
    ['fails each time', [run('failed'), run('failed')], FAILED],
    ['fails only sometimes', [run('failed'), run('passed')], INCONCLUSIVE],
    ['fails in another way each time', [run('failed', 'a'), run('failed', 'b')], INCONCLUSIVE],
    ['fails once, with no second try', [run('failed')], INCONCLUSIVE],
    ['runs only sometimes', [run('passed'), undefined], INCONCLUSIVE],
  ])('%s', (_, tries, status) => expect(judge(tries)?.status).toBe(status));
  it('is no case if it never ran', () => expect(judge([undefined, undefined])).toBeUndefined());
});

describe('shared packages', () => {
  it('reads the version and range of a federation build', () => {
    const js = 'r={"@voidable/ui":{name:`@voidable/ui`,version:`0.72.4`,scope:[`default`],shareConfig:{singleton:!0,requiredVersion:`~0.72.2`}}}';
    expect(federated(files({ 'assets/a.js': js }), '@voidable/ui')).toEqual({ version: '0.72.4', requested: '~0.72.2' });
    expect(federated(files({ 'assets/a.js': js }), '@voidable/theme')).toEqual({});
  });
  it('knows a script that registers the elements', () => {
    expect(definesVoidable('customElements.get(`void-x`)||customElements.define(`void-badge`,an)')).toBe(true);
    expect(definesVoidable('customElements.define("my-badge", X); customElements.whenDefined("void-badge")')).toBe(false);
  });
  it.each([
    ['0.73.0', '~0.72.2', false], ['0.72.0', '~0.72.2', false], ['0.72.9', '~0.72.2', true],
    ['0.73.0', '^0.72.2', false], ['1.4.0', '^1.2.3', true], ['0.73.0', '0.73.0', true],
    ['0.73.0', '>=0.70.0', true], ['0.73.0', '*', true], ['0.73.0', '1.x || 2.x', undefined],
  ])('%s in %s: %s', (version, range, ok) => expect(satisfies(version, range)).toBe(ok));
});

describe('shared packages over the states of a try', () => {
  const names = ['ui', 'theme'];
  const shell = (from: string) => ({ version: '1.0.0', provider: 'shell' as const, from: [from] });
  const app = { version: '0.9.0', provider: 'app' as const, from: ['/late.css'] };
  const clean = (state: string): PackageSample => ({
    state, complete: true, packages: { ui: { requested: '^1.0.0', loaded: [shell('/ui.js')] }, theme: { loaded: [shell('/theme.css')] } },
  });
  const late: PackageSample = { ...clean('link'), packages: { ...clean('').packages, theme: { loaded: [shell('/theme.css'), app] } } };

  it('counts what a reload loads again as one copy', () => {
    const { packages, duplicates, measured } = combine([clean('mounted'), clean('link')], names);
    expect([duplicates, measured]).toEqual([[], true]);
    expect(packages).toEqual(clean('').packages);
  });
  it.each([
    ['only the last state', [clean('mounted'), late]],
    ['a state after which it was gone', [clean('mounted'), late, clean('back')]],
  ])('keeps a second copy of %s', (_, samples) => {
    const { packages, duplicates } = combine(samples, names);
    expect(duplicates).toEqual([{ name: 'theme', state: 'link', loaded: [shell('/theme.css'), app] }]);
    expect([packages.ui!.loaded.length, packages.theme!.loaded.length]).toEqual([1, 2]);
  });
  it.each([
    ['no state', []],
    ['a state that could not be read', [clean('mounted'), { ...clean('link'), complete: false }]],
    ['a state without a package of the shell', [clean('mounted'), { ...clean('link'), packages: { ui: clean('').packages.ui! } }]],
  ])('has not measured with %s', (_, samples) => {
    expect(combine(samples, names)).toMatchObject({ duplicates: [], measured: false });
  });
});

/** A PNG of RGB pixels, each line with the filter `filter`; the pixels must fit it. */
function png(width: number, height: number, lines: number[][]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from(lines.flat()))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('pictures', () => {
  // The same two lines (10,20,30 then 20,30,40) stored with each of PNG's filters.
  const plain = decodePng(png(2, 2, [[0, 10, 20, 30, 20, 30, 40], [0, 10, 20, 30, 20, 30, 40]]));
  it.each([
    ['left', [[1, 10, 20, 30, 10, 10, 10], [1, 10, 20, 30, 10, 10, 10]]],
    ['up', [[0, 10, 20, 30, 20, 30, 40], [2, 0, 0, 0, 0, 0, 0]]],
    ['average', [[0, 10, 20, 30, 20, 30, 40], [3, 5, 10, 15, 5, 5, 5]]],
    ['paeth', [[0, 10, 20, 30, 20, 30, 40], [4, 0, 0, 0, 0, 0, 0]]],
  ])('undoes the filter %s', (_, lines) => expect([...decodePng(png(2, 2, lines)).rgb]).toEqual([...plain.rgb]));
  it('sees a blank part and a change', () => {
    const white = decodePng(png(2, 1, [[0, 255, 255, 255, 255, 255, 255]]));
    const half = decodePng(png(2, 1, [[0, 255, 255, 255, 0, 0, 0]]));
    const all = { x: 0, y: 0, width: 2, height: 1 };
    expect(summary(white, all)).toEqual({ luminance: expect.closeTo(1), varied: 0 });
    expect(summary(half, all).varied).toBe(0.5);
    expect(difference(white, half)).toBe(0.5);
    expect(difference(white, plain)).toBe(1);
  });
});
