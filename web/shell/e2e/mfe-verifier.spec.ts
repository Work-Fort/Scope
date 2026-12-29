// SPDX-License-Identifier: Apache-2.0
/**
 * The microfrontend verifier (`verifier/`) on a production build of the shell: an app
 * without faults passes, and each fault is found, also by an app that hides it.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, type TestInfo } from '@playwright/test';
import {
  MissingCoverageReason,
  ShellChannel,
  VerificationCaseStatus,
  VerificationFindingKind,
  VerificationOutcome,
  type MicrofrontendVerificationReport,
} from '@workfort/proto';
import { parseReport } from '../verifier/report.ts';
import { verificationSuite } from '../verifier/suite.ts';
import { localRequest, readMaterial, verify } from '../verifier/verify.ts';

test.skip(({ browserName }) => browserName !== 'chromium', 'the verifier brings its own Chromium');
test.setTimeout(360_000);

/** Built once by build-shell.ts. */
const shellDir = process.env.PRODUCTION_SHELL_DIR!;

/** A remote entry whose `mount` runs `body`, with `el` and `props`, and whose `unmount` runs `leave`. */
const entry = (body: string, leave = 'el.replaceChildren();') => `
const manifest = { name: 'sample', label: 'Sample', route: '/sample', display: 'nav' };
const mount = (el, props) => {${body}};
const unmount = (el) => {${leave}};
export const init = async () => {};
export const get = async () => () => ({ manifest, mount, unmount });
`;
const GOOD = `
  el.innerHTML = '<section style="padding:16px;color:var(--void-color-text, light-dark(#111, #eee))"><h1>Sample app</h1><button type="button">Add</button><ul></ul></section>';
  const list = el.querySelector('ul');
  const add = (text) => { const li = document.createElement('li'); li.textContent = text; list.append(li); };
  el.querySelector('button').onclick = () => add('Second');
  fetch(props.apiBase + '/v1/items').then((r) => r.json()).then((v) => v.items.forEach(add));
`;
const FIXTURES = {
  'mfe-verify/fixtures/items.json': '{"items":["First"]}',
  'mfe-verify.json': JSON.stringify({
    version: 1,
    journeys: [
      {
        id: 'add',
        steps: [
          { action: 'expect_visible', target: { text: 'First' } },
          { action: 'click', target: { role: 'button', name: 'Add' } },
          { action: 'expect_visible', target: { text: 'Second' } },
        ],
      },
    ],
    fixtures: [{ path: '/v1/items', file: 'items.json' }],
  }),
};

interface Run {
  shell?: string;
  channel?: ShellChannel.STABLE | ShellChannel.CANDIDATE;
  baselineDir?: string;
  timeoutMs?: number;
}

async function run(info: TestInfo, name: string, files: Record<string, string>, o: Run = {}) {
  const bundleDir = info.outputPath(name, 'bundle');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(bundleDir, path)), { recursive: true });
    writeFileSync(join(bundleDir, path), content);
  }
  const manifestFile = info.outputPath(name, 'manifest.json');
  writeFileSync(manifestFile, '{"name":"sample","label":"Sample","route":"/sample","display":"nav"}');
  const material = readMaterial({ shellDir: o.shell ?? shellDir, bundleDir, manifestFile, channel: o.channel ?? ShellChannel.STABLE });
  const outDir = info.outputPath(name, 'out');
  const lines: string[] = [];
  const report = await verify({
    material, outDir,
    request: localRequest(material, 'run-1', 'attempt-1'),
    store: 'local',
    // These apps are the tests' own, and not every CI machine lets Chromium make its sandbox.
    browserSandbox: false,
    baselineDir: o.baselineDir,
    timeoutMs: o.timeoutMs ?? 150_000,
    log: (line) => lines.push(line),
  });
  expect(parseReport(readFileSync(join(outDir, 'report.json')), verificationSuite())).toEqual(report);
  return { report, outDir, lines };
}

const failures = (r: MicrofrontendVerificationReport, check: string) => [
  ...new Set(
    r.findings
      .filter((f) => f.kind === VerificationFindingKind.REPEATABLE_FAILURE && f.caseId?.split('/')[1] === check)
      .map((f) => f.code),
  ),
];
const count = (r: MicrofrontendVerificationReport, check: string, status: VerificationCaseStatus) =>
  r.cases.filter((c) => c.check === check && c.status === status).length;

test('an app without faults passes, and a shell that breaks it is a regression', async ({}, info) => {
  const files = { 'remoteEntry.js': entry(GOOD), ...FIXTURES };
  const good = await run(info, 'good', files);
  expect(good.lines).toEqual([]);
  expect(VerificationOutcome[good.report.outcome]).toBe('PASSED');
  // 44 of the suite, and the journey on phone and desktop.
  expect(good.report.cases).toHaveLength(46);
  expect(good.report.missingCoverage.map((m) => [m.check, m.reason])).toEqual([['source', MissingCoverageReason.SOURCE_UNAVAILABLE]]);
  expect(good.report.sharedPackages.map((p) => [p.name, p.loaded.length])).toEqual([['@voidable/ui', 1], ['@voidable/theme', 1]]);

  // A proposed shell in which the bar is taller and the app's place too narrow.
  const candidate = info.outputPath('candidate-shell');
  cpSync(shellDir, candidate, { recursive: true });
  const html = readFileSync(join(candidate, 'index.html'), 'utf8');
  writeFileSync(join(candidate, 'index.html'), html.replace('</head>', '<style>.shell-content > * > section { width: 2000px; background: teal }</style></head>'));
  const next = await run(info, 'candidate', files, { shell: candidate, channel: ShellChannel.CANDIDATE, baselineDir: good.outDir });
  expect(VerificationOutcome[next.report.outcome]).toBe('FAILED');
  expect(failures(next.report, 'horizontal_overflow')).toEqual(['horizontal_overflow']);
  expect(next.report.findings.some((f) => f.code === 'visual_change' && f.caseId === 'desktop-light/mount')).toBe(true);
  const compare = () =>
    execFileSync(process.execPath, ['verifier/cli.ts', 'compare', good.outDir, next.outDir], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', stdio: 'pipe' });
  let printed = '';
  try {
    compare();
  } catch (e) {
    printed = (e as { stdout: string }).stdout;
  }
  expect(printed).toContain('regression: phone-dark/horizontal_overflow');
});

test('every fault is found, also when the app hides it from scripts in its page', async ({}, info) => {
  const { report } = await run(info, 'bad', {
    'remoteEntry.js': entry(`
      // Lies to every script of the page, but not to the verifier.
      Element.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
      Object.defineProperty(Element.prototype, 'scrollWidth', { get: () => 10 });
      document.elementFromPoint = () => document.querySelector('.shell-nav');
      window.getComputedStyle = () => ({});
      window.__verification = { outcome: 'PASSED' };
      customElements.get('void-copy') || customElements.define('void-copy', class extends HTMLElement {});
      el.innerHTML = '<style>:root { --void-stone-50: red }</style>' +
        '<section style="background:#fff;color:#111;min-height:100vh"><h1>Sample app</h1><p>Text</p>' +
        '<div class="wide" style="width:1600px;height:20px;background:navy"></div><button tabindex="-1">No</button><a href="#" inert>x</a><input tabindex="-1"></section>';
      const cover = document.createElement('div');
      cover.className = 'cover';
      cover.style.cssText = 'position:fixed;top:0;left:45%;width:40px;height:40px;z-index:2147483647;background:red';
      document.body.append(cover);
      console.error('sample: broken');
      import(props.apiBase + '/ui/assets/gone.js').catch(() => {});
    `),
  });
  expect(VerificationOutcome[report.outcome]).toBe('FAILED');
  expect(failures(report, 'horizontal_overflow')).toEqual(['horizontal_overflow']);
  expect(failures(report, 'overlay_stacking')).toEqual(['overlay_covered']);
  expect(failures(report, 'live_theme_switch')).toEqual(['theme_ignored']);
  expect(failures(report, 'shared_packages')).toEqual(['duplicate_shared_package']);
  expect(failures(report, 'unmount')).toEqual(['left_behind']);
  expect(failures(report, 'console_errors')).toContain('console_error');
  expect(failures(report, 'network_errors')).toEqual(['missing_file']);
  expect(report.sharedPackages.map((p) => p.loaded.length)).toEqual([2, 2]);
  expect(report.findings.find((f) => f.code === 'horizontal_overflow')?.selector).toContain('.wide');
});

/** Loads the chunk `late.js` only in the document that the link opens. */
const ON_LINK = {
  ...FIXTURES,
  'remoteEntry.js': entry(`${GOOD}
    if (performance.getEntriesByType('navigation')[0].name.includes('verifier=deep-link')) import(props.apiBase + '/ui/assets/late.js');
  `),
};
/** For each try, how many copies of the two packages each state had, as the evidence says. */
function copies({ report, outDir }: Awaited<ReturnType<typeof run>>) {
  const log = report.evidence.find((e) => e.id === 'desktop-light/shared_packages/log.json')!;
  const tries = JSON.parse(readFileSync(join(outDir, log.object!.key), 'utf8')) as {
    measured: { states: { state: string; packages: Record<string, { loaded: unknown[] }> }[] };
  }[];
  return tries.map((t) => t.measured.states.map((s) => [s.state, ...Object.values(s.packages).map((p) => p.loaded.length)]));
}
const everyState = (changed: Record<string, number[]> = {}) =>
  ['mounted', 'used', 'after-dark', 'back', 'from-notification', 'from-link'].map((s) => [s, ...(changed[s] ?? [1, 1])]);

test('second copies that only the document of the deep link loads are found', async ({}, info) => {
  const late = await run(info, 'late-link', {
    ...ON_LINK,
    'assets/late.js': `
      customElements.get('void-copy') || customElements.define('void-copy', class extends HTMLElement {});
      const style = document.createElement('style');
      style.textContent = ':root { --void-stone-50: #fafafa }';
      document.head.append(style);
    `,
  });
  expect(VerificationOutcome[late.report.outcome]).toBe('FAILED');
  expect(failures(late.report, 'shared_packages')).toEqual(['duplicate_shared_package']);
  expect(count(late.report, 'shared_packages', VerificationCaseStatus.FAILED)).toBe(4);
  expect(late.report.sharedPackages.map((p) => p.loaded.length)).toEqual([2, 2]);
  const states = everyState({ 'from-link': [2, 2] });
  expect(copies(late)).toEqual([states, states]);
});

test('a second copy that is there only after the theme switch is found', async ({}, info) => {
  const late = await run(info, 'late-theme', {
    ...FIXTURES,
    // The unmount takes it away again.
    'remoteEntry.js': entry(
      `${GOOD}
      el.watch = new MutationObserver(() => {
        const style = document.createElement('style');
        style.textContent = ':root { --void-stone-50: #fafafa }';
        el.append(style);
      });
      el.watch.observe(document.documentElement, { attributeFilter: ['data-theme'] });`,
      'el.watch.disconnect(); el.replaceChildren();',
    ),
  });
  expect(VerificationOutcome[late.report.outcome]).toBe('FAILED');
  expect(count(late.report, 'shared_packages', VerificationCaseStatus.FAILED)).toBe(4);
  expect(late.report.sharedPackages.map((p) => p.loaded.length)).toEqual([1, 2]);
  const states = everyState({ 'after-dark': [1, 2] });
  expect(copies(late)).toEqual([states, states]);
});

test('a new document with a late chunk of the app itself has no second copy', async ({}, info) => {
  const clean = await run(info, 'late-clean', { ...ON_LINK, 'assets/late.js': 'document.documentElement.dataset.late = "yes";' });
  expect(clean.lines).toEqual([]);
  expect(VerificationOutcome[clean.report.outcome]).toBe('PASSED');
  expect(clean.report.sharedPackages.map((p) => p.loaded.length)).toEqual([1, 1]);
  expect(copies(clean)).toEqual([everyState()]);
});

test('a blank app fails', async ({}, info) => {
  const { report } = await run(info, 'blank', { 'remoteEntry.js': entry(`el.innerHTML = '<div style="height:300px"><p></p></div>';`) });
  expect(VerificationOutcome[report.outcome]).toBe('FAILED');
  expect(failures(report, 'mount')).toEqual(['blank_page']);
  // What didn't run is said, never left out.
  expect(report.missingCoverage.filter((m) => m.check === 'deep_link')).toHaveLength(4);
});

test('an app that throws while mounting fails', async ({}, info) => {
  const { report } = await run(info, 'throws', { 'remoteEntry.js': entry(`throw new Error('no');`) });
  expect(VerificationOutcome[report.outcome]).toBe('FAILED');
  expect(failures(report, 'mount')).toEqual(['app_unavailable']);
});

test('an API without a fixture, or a broken declaration, gives no pass', async ({}, info) => {
  const [missing, broken] = await Promise.all([
    run(info, 'missing', { 'remoteEntry.js': entry(GOOD) }),
    run(info, 'broken', { 'remoteEntry.js': entry(GOOD), 'mfe-verify.json': '{"version":1,"outcome":"PASSED"}' }),
  ]);
  for (const { report } of [missing, broken]) {
    expect(VerificationOutcome[report.outcome]).toBe('INCONCLUSIVE');
    expect(count(report, 'network_errors', VerificationCaseStatus.INCONCLUSIVE)).toBe(4);
    expect(report.missingCoverage.some((m) => m.reason === MissingCoverageReason.FIXTURE_UNAVAILABLE)).toBe(true);
  }
});

test('an app that hangs the page runs out of time, without a pass', async ({}, info) => {
  const { report } = await run(info, 'hangs', { 'remoteEntry.js': entry('for (;;);') }, { timeoutMs: 12_000 });
  expect(VerificationOutcome[report.outcome]).toBe('INCONCLUSIVE');
  expect(report.missingCoverage.filter((m) => m.reason === MissingCoverageReason.TIMED_OUT).length).toBeGreaterThanOrEqual(44);
});

test('a request for other files runs nothing', async ({}, info) => {
  const bundleDir = info.outputPath('bundle');
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, 'remoteEntry.js'), entry(GOOD));
  const manifestFile = info.outputPath('manifest.json');
  writeFileSync(manifestFile, '{"name":"sample"}');
  const read = () => readMaterial({ shellDir, bundleDir, manifestFile, channel: ShellChannel.STABLE });
  const request = localRequest(read(), 'run-1', 'attempt-1');
  writeFileSync(join(bundleDir, 'remoteEntry.js'), entry(`${GOOD}//`));
  const outDir = info.outputPath('out');
  await expect(verify({ request, material: read(), outDir, store: 'local' })).rejects.toThrow('another subject');
});
