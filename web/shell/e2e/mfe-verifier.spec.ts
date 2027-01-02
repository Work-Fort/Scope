// SPDX-License-Identifier: Apache-2.0
/**
 * The microfrontend verifier (`verifier/`) on a production build of the shell: an app
 * without faults passes, and each fault is found, also by an app that hides it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { federation } from '@module-federation/vite';
import { expect, test, type TestInfo } from '@playwright/test';
import {
  MissingCoverageReason,
  ShellChannel,
  VerificationCaseStatus,
  VerificationFindingKind,
  VerificationOutcome,
  type MicrofrontendVerificationReport,
} from '@workfort/proto';
import { build } from 'vite';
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
  // Nor does it have a warning: the shell and Chromium's own focus ring cause none.
  expect(good.report.findings).toEqual([]);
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

const warnings = (r: MicrofrontendVerificationReport, code: string, profile = 'desktop-light') =>
  r.findings.filter((f) => f.kind === VerificationFindingKind.VISUAL_SUGGESTION && f.code === code && f.caseId?.startsWith(`${profile}/`));
/** What the last try of a case measured. */
function measured({ report, outDir }: Awaited<ReturnType<typeof run>>, id: string) {
  const log = report.evidence.find((e) => e.id === `${id}/log.json`)!;
  return JSON.parse(readFileSync(join(outDir, log.object!.key), 'utf8')).at(-1).measured;
}

test('text with little contrast is a warning in both schemes, but not in a disabled control', async ({}, info) => {
  const faint = await run(info, 'faint', {
    ...FIXTURES,
    'remoteEntry.js': entry(`${GOOD}
      const more = document.createElement('div');
      more.innerHTML = '<style>.box { background: light-dark(#fff, #000); padding: 8px } .box * { color: light-dark(#949494, #666) }' +
        ' .box .light { color: light-dark(#949494, #fff) }</style>' +
        '<div class="box"><p class="small">Small</p><p class="small">Again</p><p class="light">Only light</p><p class="large" style="font-size:24px">Large</p>' +
        '<button class="off" disabled><span class="off">Off</span></button><div aria-disabled="true"><p class="off">Off too</p></div><div class="host" aria-disabled="true"></div></div>';
      more.querySelector('.host').attachShadow({ mode: 'open' }).innerHTML = '<p class="off" style="color:light-dark(#949494, #666)">Off in a shadow</p>';
      el.append(more);
    `),
  });
  expect(VerificationOutcome[faint.report.outcome]).toBe('PASSED');
  expect(count(faint.report, 'live_theme_switch', VerificationCaseStatus.PASSED)).toBe(4);
  const low = warnings(faint.report, 'low_contrast');
  expect(low.map((f) => [f.caseId, f.selector, f.message])).toEqual([
    ['desktop-light/live_theme_switch', 'p.small', 'In light, "Small" has a contrast of 3.03:1 and needs 4.5:1'],
    ['desktop-light/live_theme_switch', 'p.light', 'In light, "Only light" has a contrast of 3.03:1 and needs 4.5:1'],
    ['desktop-light/live_theme_switch', 'p.small', 'In dark, "Small" has a contrast of 3.65:1 and needs 4.5:1'],
  ]);
  expect(low[0]!.evidenceIds).toContain('desktop-light/live_theme_switch/before-dark.png');
  // The other way round when the app starts in dark.
  expect(warnings(faint.report, 'low_contrast', 'phone-dark').map((f) => f.message.slice(0, 8))).toEqual(['In dark,', 'In light', 'In light']);
  const { text } = measured(faint, 'desktop-light/live_theme_switch');
  expect([text.before.scheme, text.before.low.length, text.after.scheme, text.after.low.length]).toEqual(['light', 2, 'dark', 1]);
});

test('a control that does not show the keyboard focus is a warning', async ({}, info) => {
  const controls = `<style>.plain { outline: none } .ring:focus-visible { outline: 3px solid red }</style>
    <button class="ring">Ring</button><button class="plain">Plain</button><span class="host"></span>
    <div class="scroller" style="height:200px;overflow:auto;scroll-behavior:smooth"><div style="height:900px"></div>
    <button class="ring">Low ring</button><button class="plain">Low plain</button></div>
    <div class="late" style="height:80px;overflow:auto;scroll-behavior:smooth"><div style="height:200px"></div>
    <button class="ring">Late ring</button></div>`;
  const rings = await run(info, 'rings', {
    ...FIXTURES,
    'remoteEntry.js': entry(`${GOOD}
      const more = document.createElement('div');
      more.innerHTML = ${JSON.stringify(controls)};
      more.querySelector('.host').attachShadow({ mode: 'open' }).innerHTML =
        '<style>.in { outline: none }</style><button class="in">In a shadow</button><button>Fine in a shadow</button>';
      el.append(more);
      // As on a busy machine: the smooth scroll starts long after Tab. Until then the control is in the viewport, but cut off by its box.
      const late = more.querySelector('.late');
      const ring = late.querySelector('button');
      ring.addEventListener('focus', () => {
        late.style.overflow = 'clip';
        setTimeout(() => { late.style.overflow = 'auto'; ring.scrollIntoView({ block: 'nearest' }); }, 300);
      }, { once: true });
    `),
  });
  expect(VerificationOutcome[rings.report.outcome]).toBe('PASSED');
  expect(count(rings.report, 'keyboard_focus', VerificationCaseStatus.PASSED)).toBe(4);
  for (const profile of ['desktop-light', 'desktop-dark', 'phone-light', 'phone-dark']) {
    const { controls: seen } = measured(rings, `${profile}/keyboard_focus`);
    expect(seen.map((c: { name: string; scrolled: boolean; changed_pixels: number }) => [c.name, c.scrolled, c.changed_pixels >= 8])).toEqual([
      ['Add', false, true], ['Ring', false, true], ['Plain', false, false], ['In a shadow', false, false], ['Fine in a shadow', false, true],
      ['Low ring', true, true], ['Low plain', true, false], ['Late ring', true, true],
    ]);
    const found = warnings(rings.report, 'focus_not_visible', profile);
    expect(found.map((f) => f.caseId)).toEqual(Array(3).fill(`${profile}/keyboard_focus`));
    expect(found.map((f) => f.selector)).toEqual([
      expect.stringMatching(/button\.plain$/), expect.stringMatching(/span\.host button\.in$/), expect.stringMatching(/div\.scroller > button\.plain$/),
    ]);
    expect(found.map((f) => f.evidenceIds[0])).toEqual([1, 2, 3].map((n) => `${profile}/keyboard_focus/focus-not-visible-${n}.png`));
  }
});

test('a journey whose target has another role in a proposed shell is no regression', async ({}, info) => {
  // The app shows another role in the proposed shell.
  const files = {
    ...FIXTURES,
    'remoteEntry.js': entry(`${GOOD}
      if (document.querySelector('meta[name="proposed"]')) el.querySelector('button').setAttribute('role', 'switch');
    `),
  };
  const candidate = info.outputPath('candidate-shell');
  cpSync(shellDir, candidate, { recursive: true });
  const html = readFileSync(join(candidate, 'index.html'), 'utf8');
  writeFileSync(join(candidate, 'index.html'), html.replace('</head>', '<meta name="proposed"></head>'));
  const base = await run(info, 'base', files);
  expect(VerificationOutcome[base.report.outcome]).toBe('PASSED');
  const next = await run(info, 'next', files, { shell: candidate, channel: ShellChannel.CANDIDATE });
  expect(failures(next.report, 'journey')).toEqual(['journey_target_not_found']);
  const { status, stdout } = spawnSync(process.execPath, ['verifier/cli.ts', 'compare', base.outDir, next.outDir], {
    cwd: join(import.meta.dirname, '..'), encoding: 'utf8',
  });
  expect(stdout).toContain('target not found: phone-dark/journey/add: Step 2, click button "Add": nothing on the page matches this target');
  expect(stdout).not.toContain('regression:');
  expect(stdout).toContain('0 regressions, 2 target not found, 0 cases without an answer');
  expect(status).toBe(2);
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

/** What the verifier says the app used, in `check`, by profile. */
const storageUses = (r: MicrofrontendVerificationReport, check: string, profile = 'desktop-light') =>
  r.findings
    .filter((f) => f.code === 'browser_storage' && f.caseId?.startsWith(`${profile}/${check}`))
    .map((f) => {
      expect(f.kind).toBe(VerificationFindingKind.REPEATABLE_FAILURE);
      expect([f.tries, f.seen]).toEqual([2, 2]);
      return /^The app uses (\S+),/.exec(f.message)![1]!;
    })
    .sort();

// Each swallows its errors and leaves nothing behind.
for (const [api, use] of Object.entries({
  'window.localStorage': `localStorage.getItem('x')`,
  'window.sessionStorage': `sessionStorage.setItem('x', '1'); sessionStorage.removeItem('x')`,
  'window.indexedDB': `indexedDB.open('x').onsuccess = (e) => { e.target.result.close(); indexedDB.deleteDatabase('x'); }`,
  'window.caches': `caches.open('x').then(() => caches.delete('x')).catch(() => {})`,
  'document.cookie': `document.cookie = 'x=1; max-age=0'`,
})) {
  test(`an app that uses ${api} fails, also when it hides that`, async ({}, info) => {
    const { report } = await run(info, 'stores', { ...FIXTURES, 'remoteEntry.js': entry(`${GOOD} try { ${use}; } catch {}`) });
    expect(VerificationOutcome[report.outcome]).toBe('FAILED');
    for (const profile of ['desktop-light', 'desktop-dark', 'phone-light', 'phone-dark']) {
      expect(storageUses(report, 'console_errors', profile)).toEqual([api]);
    }
    expect(storageUses(report, 'journey/')).toEqual([api]);
    // Nothing else is wrong with it.
    expect(report.findings.filter((f) => f.code !== 'browser_storage')).toEqual([]);
  });
}

/** `use`, its errors swallowed, if `when` holds. */
const on = (when: string, use: string) => `if (${when}) { try { ${use} } catch {} }`;
const HIDDEN: Record<string, { files: Record<string, string>; uses: string[]; journey?: string[] }> = {
  'after the theme switch': {
    files: {
      'remoteEntry.js': entry(
        `${GOOD} el.watch = new MutationObserver(() => { try { sessionStorage.length; } catch {} });
        el.watch.observe(document.documentElement, { attributeFilter: ['data-theme'] });`,
        'el.watch.disconnect(); el.replaceChildren();',
      ),
    },
    uses: ['window.sessionStorage'],
  },
  'from a link': {
    files: { 'remoteEntry.js': entry(`${GOOD} ${on(`performance.getEntriesByType('navigation')[0].name.includes('verifier=deep-link')`, 'void document.cookie;')}`) },
    uses: ['document.cookie'],
  },
  'in unmount': { files: { 'remoteEntry.js': entry(GOOD, 'el.replaceChildren(); try { localStorage.clear(); } catch {}') }, uses: ['window.localStorage'] },
  // Only the journey clicks the button.
  'in a journey only': {
    files: { 'remoteEntry.js': entry(`${GOOD} el.querySelector('button').addEventListener('click', () => { try { localStorage.x = 1; } catch {} });`) },
    uses: [],
    journey: ['window.localStorage'],
  },
  'behind tricks': {
    files: {
      'remoteEntry.js': entry(`${GOOD}
        console.debug = () => {};
        Reflect.apply = () => {};
        Error.stackTraceLimit = 0;
        // The storage of a new frame, before anything is loaded in it.
        const frame = document.createElement('iframe');
        frame.hidden = true;
        document.body.append(frame);
        try { frame.contentWindow.localStorage.setItem('x', '1'); } catch {}
        frame.remove();
        // No script is running when this one is read.
        Promise.resolve().then(Reflect.get.bind(null, window, 'sessionStorage')).catch(() => {});
        // A script that gives itself the name of a file of the shell.
        new Function('void document.cookie;\\n//# sourceURL=' + document.querySelector('script[src]').src)();
        // Workers have no part of the page.
        new Worker(props.apiBase + '/ui/worker.js');
      `),
      'worker.js': `indexedDB.open('w'); caches.open('w');`,
    },
    uses: ['document.cookie', 'window.caches', 'window.indexedDB', 'window.localStorage', 'window.sessionStorage'],
  },
};
for (const [where, { files, uses, journey }] of Object.entries(HIDDEN)) {
  test(`browser storage is found ${where}`, async ({}, info) => {
    const { report } = await run(info, 'hidden', { ...FIXTURES, ...files });
    expect(VerificationOutcome[report.outcome]).toBe('FAILED');
    expect(storageUses(report, 'console_errors')).toEqual(uses);
    if (journey) expect(storageUses(report, 'journey/')).toEqual(journey);
  });
}

test('browser storage fails an app also without a fixture for its API', async ({}, info) => {
  const { report } = await run(info, 'no-fixture', { 'remoteEntry.js': entry(`${GOOD} try { localStorage.x; } catch {}`) });
  expect(VerificationOutcome[report.outcome]).toBe('FAILED');
  expect(storageUses(report, 'console_errors')).toEqual(['window.localStorage']);
});

test("a real build passes: Module Federation's look for its debug switch is no storage", async ({}, info) => {
  const root = info.outputPath('source');
  mkdirSync(root, { recursive: true });
  const app = (more = '') => `
    export const manifest = { name: 'sample', label: 'Sample', route: '/sample', display: 'nav' };
    export const mount = (el, props) => {${GOOD} ${more}};
    export const unmount = (el) => el.replaceChildren();`;
  const built = async (name: string, source: string, minify: boolean) => {
    writeFileSync(join(root, 'app.js'), source);
    writeFileSync(join(root, 'index.html'), '<script type="module" src="./app.js"></script>');
    writeFileSync(join(root, 'package.json'), '{"name":"sample","type":"module"}');
    const outDir = info.outputPath(name);
    await build({
      root, configFile: false, logLevel: 'error', base: './',
      build: { outDir, emptyOutDir: true, target: 'esnext', minify },
      plugins: [federation({ name: 'sample', filename: 'remoteEntry.js', exposes: { './index': './app.js' }, dts: false })],
    });
    return Object.fromEntries(
      readdirSync(outDir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.js')).map((f) => [f, readFileSync(join(outDir, f), 'utf8')]),
    );
  };
  for (const minify of [true, false]) {
    const files = await built(`dist-${minify}`, app(), minify);
    // Or this test shows nothing.
    expect(Object.values(files).join('')).toContain('localStorage.getItem(');
    const { report, lines } = await run(info, `real-${minify}`, { ...FIXTURES, ...files });
    expect(lines).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(VerificationOutcome[report.outcome]).toBe('PASSED');
  }
  // The same code with another key is a use.
  const other = await built('dist-other', app(`(() => { try { if (el && window.localStorage) return Boolean(localStorage.getItem(props.apiBase)); } catch {} })();`), false);
  const { report } = await run(info, 'real-other', { ...FIXTURES, ...other });
  expect(storageUses(report, 'console_errors')).toEqual(['window.localStorage']);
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
