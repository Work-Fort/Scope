// SPDX-License-Identifier: Apache-2.0
import { deflateSync } from 'node:zlib';
import { create } from '@bufbuild/protobuf';
import {
  MicrofrontendVerificationReportSchema,
  VerificationCaseOrigin,
  VerificationCaseStatus,
  VerificationFindingKind,
} from '@workfort/proto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareReports } from './compare.ts';
import { lowContrast, requiredContrast } from './contrast.ts';
import { isDigest } from './digest.ts';
import { readDeclaration } from './journeys.ts';
import { changedPixels, crop, decodePng, difference, summary } from './png.ts';
import type { FocusState } from './probe.ts';
import { Session, withStorage, type CheckResult, type Warning } from './session.ts';
import { combine, definesVoidable, federated, satisfies, type PackageSample } from './shared.ts';
import { isDebugRead, offsetOf } from './storage.ts';
import { judge, repeatedWarnings } from './verify.ts';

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

describe('warnings', () => {
  const run = (...warnings: Warning[]): CheckResult => ({ status: 'passed', problems: [], warnings, measured: null, screenshots: [] });
  const [a, b] = [{ code: 'low_contrast', message: 'a' }, { code: 'low_contrast', message: 'b' }];
  it('count only if every try that ran has them', () => {
    expect(repeatedWarnings([run(a, b), run(b)])).toEqual([b]);
    expect(repeatedWarnings([run(a), undefined])).toEqual([a]);
    expect(repeatedWarnings([undefined])).toEqual([]);
  });
  it('leave the status alone', () => expect(judge([run(a)])?.status).toBe(VerificationCaseStatus.PASSED));
});

describe('browser storage', () => {
  const [use, error] = [{ code: 'browser_storage', message: 'u' }, { code: 'console_error', message: 'e' }];
  it('fails a case whatever else is unsure', () => {
    expect(withStorage([use], [error], true, null)).toMatchObject({ status: 'failed', problems: [use] });
    expect(withStorage([use], [error], false, null)).toMatchObject({ status: 'failed', problems: [use, error] });
    expect(withStorage([], [error], true, null)).toMatchObject({ status: 'inconclusive', problems: [error] });
    expect(withStorage([], [], true, null).status).toBe('inconclusive');
    expect(withStorage([], [], false, null).status).toBe('passed');
  });

  const reads = (source: string) => [...source.matchAll(/localStorage/g)].map((m) => isDebugRead(source, m.index));
  it.each([
    'if (isBrowserEnv() && window.localStorage) return Boolean(localStorage.getItem(BROWSER_LOG_KEY));',
    'try{if(s()&&window.localStorage)return!!localStorage.getItem(a)}catch{}',
    'return s()&&window.localStorage?!!localStorage.getItem("FEDERATION_DEBUG"):!1',
  ])("knows Module Federation's look for its debug switch: %s", (source) => expect(reads(source)).toEqual([true, true]));
  it.each([
    'if (window.localStorage) return localStorage.getItem(a)',
    'if (window.localStorage) localStorage.setItem(a, b)',
    'const s = window.localStorage; return !!s.getItem(a)',
  ])('takes nothing else for it: %s', (source) => expect(reads(source)).not.toContain(true));
  it('knows only that place of a script', () => {
    const source = 'localStorage.x = 1;\nif(s()&&window.localStorage)return!!localStorage.getItem(a)';
    expect(reads(source)).toEqual([false, true, true]);
    expect(isDebugRead(source, offsetOf(source, 1, 16))).toBe(true);
    expect(isDebugRead(source, offsetOf(source, 0, 0))).toBe(false);
  });
});

describe('contrast', () => {
  it.each([
    [16, '400', 4.5], [23.9, '400', 4.5], [24, '400', 3], [18.66, '700', 3], [18.66, 'bold', 3],
    [18.66, '600', 4.5], [18.6, '900', 4.5],
  ])('%d px in %s needs %d:1', (size, weight, ratio) => expect(requiredContrast(size, weight)).toBe(ratio));
  it('warns only between unreadable and enough', () => {
    const text = (contrast: number, fontSize = 16) => ({ text: 'x', selector: 'p', contrast, fontSize, fontWeight: '400' });
    const low = lowContrast([text(1.49), text(1.5), text(4.499), text(4.5), text(2.99, 24), text(3, 24)]);
    expect(low.map((t) => [t.contrast, t.required])).toEqual([[1.5, 4.5], [4.49, 4.5], [2.99, 3]]);
    expect(lowContrast(Array.from({ length: 30 }, () => text(2)))).toHaveLength(10);
  });
});

describe('compareReports', () => {
  const { PASSED, FAILED, INCONCLUSIVE } = VerificationCaseStatus;
  const { SUITE, JOURNEY } = VerificationCaseOrigin;
  const report = (status: VerificationCaseStatus | undefined, codes: string[] = [], origin = JOURNEY) =>
    create(MicrofrontendVerificationReportSchema, {
      cases: status === undefined ? [] : [{ id: 'a', check: origin === JOURNEY ? 'journey' : 'mount', origin, status }],
      findings: codes.map((code) => ({ kind: VerificationFindingKind.REPEATABLE_FAILURE, code, message: code, caseId: 'a' })),
    });
  const gone = 'journey_target_not_found';
  it.each([
    ['still passes', report(PASSED), {}, 0],
    ['lost its target', report(FAILED, [gone]), { targetNotFound: [{ id: 'a', why: gone }] }, 2],
    ['lost its target and has an error', report(FAILED, [gone, 'console_error']), { regressions: [{ id: 'a', why: gone }] }, 1],
    ['fails in another step', report(FAILED, ['journey_step']), { regressions: [{ id: 'a', why: 'journey_step' }] }, 1],
    ['is no journey', report(FAILED, [gone], SUITE), { regressions: [{ id: 'a', why: gone }] }, 1],
    ['fails without a finding', report(FAILED), { regressions: [{ id: 'a' }] }, 1],
    ['is inconclusive', report(INCONCLUSIVE), { noAnswer: [{ id: 'a' }] }, 2],
    ['is missing', report(undefined), { noAnswer: [{ id: 'a' }] }, 2],
  ])('a case that %s', (_, candidate, lists, exitCode) =>
    expect(compareReports(report(PASSED), candidate)).toEqual({ regressions: [], targetNotFound: [], noAnswer: [], ...lists, exitCode }));
  it('ignores what did not pass before', () => expect(compareReports(report(FAILED), report(FAILED, ['x'])).exitCode).toBe(0));
  it('puts a regression before the rest', () => {
    const [base, next] = [report(PASSED), report(FAILED, [gone])];
    base.cases.push({ ...base.cases[0]!, id: 'b' });
    next.cases.push({ ...next.cases[0]!, id: 'b' });
    expect(compareReports(base, next)).toMatchObject({ regressions: [{ id: 'b' }], targetNotFound: [{ id: 'a' }], exitCode: 1 });
  });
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
  it('cuts out a part, as far as it is inside', () => {
    const p = decodePng(png(3, 2, [[0, 1, 1, 1, 2, 2, 2, 3, 3, 3], [0, 4, 4, 4, 5, 5, 5, 6, 6, 6]]));
    expect(crop(p, { x: 1, y: 0, width: 1, height: 2 })).toEqual({ width: 1, height: 2, rgb: new Uint8Array([2, 2, 2, 5, 5, 5]) });
    expect(crop(p, { x: 1.5, y: 1, width: 9, height: 9 })).toEqual({ width: 2, height: 1, rgb: new Uint8Array([5, 5, 5, 6, 6, 6]) });
    expect(crop(p, { x: -5, y: -5, width: 6, height: 6 }).rgb).toEqual(new Uint8Array([1, 1, 1]));
    expect(crop(p, { x: 7, y: 7, width: 2, height: 2 })).toEqual({ width: 0, height: 0, rgb: new Uint8Array() });
  });
  it('counts changed pixels', () => {
    const a = decodePng(png(3, 1, [[0, 9, 9, 9, 9, 9, 9, 9, 9, 9]]));
    const b = decodePng(png(3, 1, [[0, 9, 9, 25, 9, 26, 9, 99, 99, 99]]));
    expect(changedPixels(a, a)).toBe(0);
    // A channel has to differ by more than 16.
    expect(changedPixels(a, b)).toBe(2);
    expect(changedPixels(a, plain)).toBe(4);
  });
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

describe('the wait for the page to scroll to the focus', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Runs `focused` on a page whose control is at `y(ms)`, in a box that shows what is above 200. */
  async function focused(y: (ms: number) => number) {
    const start = Date.now();
    const focus = async (): Promise<FocusState> => {
      const at = y(Date.now() - start);
      const control = { key: 1, selector: 'button', name: '', rect: { x: 0, y: at, width: 50, height: 20 }, visible: at < 200 };
      return { focusable: 1, inside: true, element: 'button', scroll: `0,${900 - at}`, control };
    };
    const found = Session.prototype.focused.call({ probe: { focus } } as unknown as Session);
    await vi.runAllTimersAsync();
    const { control } = await found;
    return { y: control!.rect.y, visible: control!.visible };
  }
  async function waited(y: (ms: number) => number) {
    const start = Date.now();
    await focused(y);
    return Date.now() - start;
  }

  it('waits for a scroll that starts late', async () => {
    expect(await focused((ms) => (ms < 350 ? 900 : Math.max(100, 900 - (ms - 350) * 2)))).toEqual({ y: 100, visible: true });
  });
  it('waits for a scroll whose frames are far apart', async () => {
    expect(await focused((ms) => Math.max(100, 900 - Math.floor(ms / 150) * 250))).toEqual({ y: 100, visible: true });
  });
  it('goes on soon with a control in sight, later with one that stays out of sight, and gives up on endless motion', async () => {
    expect(await waited(() => 100)).toBe(160);
    expect(await waited(() => 900)).toBe(480);
    expect(await waited((ms) => 100 + (ms % 97))).toBe(2000);
  });
});
