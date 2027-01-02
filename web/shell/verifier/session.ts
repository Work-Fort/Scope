// SPDX-License-Identifier: Apache-2.0
/** One try of the mandatory suite in one profile: a new browser context, as a user would go through the app. */
import type { Browser, BrowserContext, CDPSession, ConsoleMessage, Page } from '@playwright/test';
import { TARGET_NOT_FOUND } from './compare.ts';
import { lowContrast } from './contrast.ts';
import type { FileSet } from './digest.ts';
import { FORT, HOME, ORIGIN, serveFort, Traffic, type Subject } from './fort.ts';
import type { Journey, Target } from './journeys.ts';
import { changedPixels, crop, decodePng, summary, type Rect } from './png.ts';
import { Probe, type ContentState, type FocusState } from './probe.ts';
import { combine, definesVoidable, federated, type PackageSample, type PackageUse, type ShellBuild } from './shared.ts';
import { StorageWatch } from './storage.ts';
import { SHARED_PACKAGES, type Check, type Profile } from './suite.ts';

export interface Problem {
  code: string;
  message: string;
  selector?: string;
}

/** Something to look at that never changes the result. */
export interface Warning extends Problem {
  /** A picture of it. */
  shot?: { name: string; png: Buffer };
}

export interface CheckResult {
  status: 'passed' | 'failed' | 'inconclusive';
  problems: Problem[];
  warnings?: Warning[];
  /** What was measured, for the log. */
  measured: unknown;
  screenshots: { name: string; png: Buffer }[];
  route?: string;
}

export interface SessionResult {
  checks: Partial<Record<Check, CheckResult>>;
  /** Why the checks that aren't in `checks` didn't run. */
  stopped?: string;
  packages: Record<string, PackageUse>;
}

export interface SessionInput {
  browser: Browser;
  shell: FileSet;
  build: ShellBuild;
  subject: Subject;
  signal: AbortSignal;
}

const STEP_MS = 10_000;
const LOAD_MS = 20_000;
/** Controls of the app whose focus is looked at. */
const MAX_CONTROLS = 20;
/** Around a control, for a ring outside its box. */
const RING_PAD = 8;
/** Fewer changed pixels than this can't be seen. */
const MIN_RING_PIXELS = 8;
const MAX_RING_SHOTS = 5;
/** Between two looks at a page that may be scrolling to the focus. */
const SCROLL_SAMPLE_MS = 80;
/** Looks in a row without a change after which the page rests. */
const RESTING_SAMPLES = 2;
/** The same for a control that can't be seen: on a busy machine a smooth scroll to it starts late. */
const UNSEEN_SAMPLES = 6;
const MAX_SCROLL_MS = 2000;

const passed = (measured: unknown, screenshots: CheckResult['screenshots'] = []): CheckResult => ({
  status: 'passed', problems: [], measured, screenshots,
});
const judged = (problems: Problem[], measured: unknown, screenshots: CheckResult['screenshots'] = []): CheckResult => ({
  status: problems.length > 0 ? 'failed' : 'passed', problems, measured, screenshots,
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A page of the shell with the app in its fort, watched from outside. */
export class Session {
  readonly traffic = new Traffic();
  readonly errors: Problem[] = [];
  /** The shared packages in each state in which the app was mounted. */
  readonly samples: PackageSample[] = [];
  /** Scripts of this document that registered Voidable's elements, by whose files they are. */
  readonly voidable = { shell: new Set<string>(), app: new Set<string>() };
  /** Scripts of this document that were gone before they could be read. */
  private readonly unread = new Set<string>();
  private readonly parsing = new Set<Promise<void>>();
  private readonly input: SessionInput;
  readonly profile: Profile;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly probe: Probe;
  private readonly storage: StorageWatch;

  private constructor(input: SessionInput, profile: Profile, context: BrowserContext, page: Page, cdp: CDPSession) {
    this.input = input;
    this.profile = profile;
    this.context = context;
    this.page = page;
    this.probe = new Probe(cdp);
    this.storage = new StorageWatch(cdp);
  }

  static async open(input: SessionInput, profile: Profile): Promise<Session> {
    const context = await input.browser.newContext({
      viewport: { width: profile.width, height: profile.height },
      colorScheme: profile.scheme,
      hasTouch: profile.phone,
      isMobile: profile.phone,
      deviceScaleFactor: 1,
      locale: 'en-US',
      timezoneId: 'UTC',
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    context.setDefaultTimeout(STEP_MS);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const session = new Session(input, profile, context, page, cdp);
    await serveFort(context, input.shell, input.subject, session.traffic, { 'wf-theme': profile.scheme });
    await session.watch(cdp);
    return session;
  }

  close(): Promise<void> {
    return this.context.close().catch(() => undefined);
  }

  private async watch(cdp: CDPSession): Promise<void> {
    this.page.on('console', (m) => this.onConsole(m));
    this.page.on('pageerror', (e) => this.errors.push({ code: 'uncaught_error', message: String(e.stack ?? e).slice(0, 1000) }));
    this.page.on('crash', () => this.errors.push({ code: 'page_crash', message: 'The page crashed' }));
    // A dialog of the browser would hold up the page.
    this.page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
    cdp.on('Debugger.scriptParsed', (script) => {
      // A name that a script gave itself (sourceURL) proves nothing about where it is from.
      const url = script.hasSourceURL ? '' : script.url;
      const path = url.startsWith(`${ORIGIN}/`) ? new URL(url).pathname : '';
      const ours = path !== '' && this.input.shell.has(path.slice(1));
      this.storage.script(script.scriptId, path, ours);
      const read = cdp
        .send('Debugger.getScriptSource', { scriptId: script.scriptId })
        .then(({ scriptSource }) => {
          if (definesVoidable(scriptSource)) this.voidable[ours ? 'shell' : 'app'].add(path || 'a script made in the page');
        })
        // Playwright's own scripts, which have no address, may be gone already.
        .catch(() => void (path && this.unread.add(path)))
        .finally(() => this.parsing.delete(read));
      this.parsing.add(read);
    });
    await cdp.send('Debugger.enable');
    await cdp.send('Debugger.setSkipAllPauses', { skip: true });
    await this.storage.start(this.page, ORIGIN);
  }

  private onConsole(m: ConsoleMessage): void {
    // Chromium's line about a failed request: the check of the network counts those.
    if (m.type() !== 'error' || m.text().startsWith('Failed to load resource')) return;
    this.errors.push({ code: 'console_error', message: `${m.text()} (${m.location().url})`.slice(0, 1000) });
  }

  /** Each kind of browser storage that the app used until now. */
  async stored(): Promise<Problem[]> {
    await this.storage.settle();
    return [...this.storage.uses.values()].map(({ api, from }) => ({
      code: 'browser_storage', message: `The app uses ${api}, and nothing may be kept in the browser (${from})`.slice(0, 1000),
    }));
  }

  private url(route: string): string {
    return `${ORIGIN}/forts/${FORT}${route}`;
  }

  /** Loads a new document. What the one before had loaded says nothing about this one. */
  async goto(route: string): Promise<void> {
    await Promise.all(this.parsing);
    await this.storage.settle();
    for (const scripts of [this.voidable.shell, this.voidable.app, this.unread]) scripts.clear();
    await this.page.goto(this.url(route), { timeout: LOAD_MS });
  }

  /** The page once `ok` holds, or as it is after the wait. */
  async until(ok: (s: ContentState) => boolean, ms = STEP_MS): Promise<{ ok: boolean; state: ContentState }> {
    const end = Date.now() + ms;
    for (;;) {
      this.input.signal.throwIfAborted();
      // Between two documents there is nothing to look at.
      const state = await this.probe.content().catch(() => undefined);
      if (state && ok(state)) return { ok: true, state };
      if (Date.now() > end) return { ok: false, state: state ?? (await this.probe.content()) };
      await sleep(50);
    }
  }

  private readonly atHome = (s: ContentState) => s.home;
  private readonly atApp = (s: ContentState) =>
    !s.home && !s.loading && s.rect !== null && s.elements > 1 && s.path.startsWith(`/forts/${FORT}${this.input.subject.app.route}`);

  async waitForHome(): Promise<ContentState> {
    const { ok, state } = await this.until(this.atHome, LOAD_MS);
    if (!ok) throw new Error(`the shell didn't show the verifier's own app (${state.unavailable ?? state.path})`);
    return state;
  }

  /** A picture once two in a row are the same; the last one if the page never rests. */
  async picture(): Promise<Buffer> {
    let last = await this.page.screenshot({ animations: 'disabled', caret: 'hide' });
    for (let i = 0; i < 8; i++) {
      await sleep(120);
      const next = await this.page.screenshot({ animations: 'disabled', caret: 'hide' });
      if (next.equals(last)) return next;
      last = next;
    }
    return last;
  }

  /** A part of the page as it is now. */
  part(clip: Rect): Promise<Buffer> {
    return this.page.screenshot({ clip, animations: 'disabled', caret: 'hide' });
  }

  /** Where the focus is, once the page has stopped scrolling to it. */
  async focused(): Promise<FocusState> {
    const end = Date.now() + MAX_SCROLL_MS;
    let last = await this.probe.focus();
    for (let same = 0; Date.now() < end; ) {
      await sleep(SCROLL_SAMPLE_MS);
      const next = await this.probe.focus();
      same = JSON.stringify([next.scroll, next.control]) === JSON.stringify([last.scroll, last.control]) ? same + 1 : 0;
      last = next;
      if (same >= (next.control && !next.control.visible ? UNSEEN_SAMPLES : RESTING_SAMPLES)) break;
    }
    return last;
  }

  /** Waits for the app and says what is wrong if it doesn't show. */
  async appears(name: string): Promise<{ problems: Problem[]; state: ContentState; shot: { name: string; png: Buffer }; varied: number; luminance: number }> {
    const { ok, state: first } = await this.until((s) => this.atApp(s) || s.unavailable !== null, LOAD_MS);
    // Its data and styles may come after its first element.
    if (ok) await this.page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined);
    const png = await this.picture();
    const state = await this.probe.content();
    const seen = state.rect ? summary(decodePng(png), state.rect) : { varied: 0, luminance: 0 };
    const problems: Problem[] = [];
    if (state.unavailable !== null) {
      problems.push({ code: 'app_unavailable', message: `The shell can't show the app: ${state.unavailable}` });
    } else if (!ok) {
      problems.push({ code: 'not_mounted', message: `The app showed nothing within ${LOAD_MS / 1000} s (${first.path})` });
    } else if (!this.atApp(state)) {
      problems.push({ code: 'app_gone', message: 'The app disappeared after it had mounted' });
    } else if (seen.varied < 0.0002) {
      problems.push({ code: 'blank_page', message: 'The app mounted, but its part of the page is blank' });
    }
    return { problems, state, shot: { name, png }, ...seen };
  }

  /** `appears` for the suite: each state in which it expects the app is also one to measure the shared packages in. */
  async mounted(name: string): ReturnType<Session['appears']> {
    const seen = await this.appears(name);
    await this.sample(name, seen.problems.length === 0);
    return seen;
  }

  async sample(state: string, shown = true): Promise<void> {
    const packages = await this.packages();
    this.samples.push({ state, complete: shown && this.unread.size === 0, packages });
  }

  /** Opens an app from the 9-dot menu, as a user does. */
  async launch(name: string): Promise<void> {
    await this.page.locator('.app-launcher__trigger').click();
    await this.page.locator(`.app-launcher__tile[data-service="${name}"]`).click();
  }

  /** The shared packages on the page as it is now. One that the shell always loads and that isn't seen wasn't measured, so it is left out. */
  private async packages(): Promise<Record<string, PackageUse>> {
    await Promise.all(this.parsing);
    const { build, subject, shell } = this.input;
    const ui = federated(subject.files, '@voidable/ui');
    const theme = federated(subject.files, '@voidable/theme');
    const use = (name: string, asked: { version?: string; requested?: string }, from: { shell: string[]; app: string[] }): PackageUse => ({
      ...(asked.requested ? { requested: asked.requested } : {}),
      loaded: [
        ...(from.shell.length > 0 ? [{ version: build.libraries[name]!, provider: 'shell' as const, from: from.shell }] : []),
        ...(from.app.length > 0 ? [{ version: asked.version ?? 'unknown', provider: 'app' as const, from: from.app }] : []),
      ],
    });
    const sheets = (await this.probe.themeSheets()).map((href) => (href ? new URL(href).pathname : 'a style in the page'));
    const ofShell = (path: string) => shell.has(path.slice(1));
    const all = {
      '@voidable/ui': use('@voidable/ui', ui, { shell: [...this.voidable.shell], app: [...this.voidable.app] }),
      '@voidable/theme': use('@voidable/theme', theme, { shell: sheets.filter(ofShell), app: sheets.filter((p) => !ofShell(p)) }),
    };
    return Object.fromEntries(Object.entries(all).filter(([, { loaded }]) => loaded.some((c) => c.provider === 'shell')));
  }
}

/** Goes through the whole suite once. */
export async function runSuite(input: SessionInput, profile: Profile): Promise<SessionResult> {
  const { app } = input.subject;
  const s = await Session.open(input, profile);
  const checks: SessionResult['checks'] = {};
  let stopped: string | undefined;
  let stored: Problem[] = [];
  const abort = () => void s.close();
  input.signal.addEventListener('abort', abort, { once: true });
  try {
    await s.goto(HOME.route);
    const before = await s.waitForHome();

    await s.launch(app.name);
    const mount = await s.mounted('mounted');
    checks.mount = { ...judged(mount.problems, { state: mount.state, varied: mount.varied }, [mount.shot]), route: app.route };
    if (mount.problems.length > 0) throw new Error(`the app didn't mount: ${mount.problems[0]!.message}`);

    const wide = await s.probe.overflow();
    const excess = Math.max(wide.page - wide.viewport, wide.content - wide.contentBox, wide.culprits[0]?.px ?? 0);
    checks.horizontal_overflow = judged(
      excess > 1
        ? [{
            code: 'horizontal_overflow',
            message: `The app is ${excess} px wider than its place in a ${profile.width} px page`,
            ...(wide.culprits[0] ? { selector: wide.culprits[0].selector } : {}),
          }]
        : [],
      wide,
      [mount.shot],
    );

    checks.overlay_stacking = await overlays(s);
    checks.keyboard_focus = await keyboard(s);
    // The menu and the focus may have made the app load more.
    await s.sample('used');
    checks.live_theme_switch = await themeSwitch(s, mount.luminance);

    const errorsBefore = s.errors.length;
    await s.launch(HOME.name);
    const away = await s.until((c) => c.home);
    // What an app takes away with an animation may need a moment.
    const clean = await s.until((c) => c.home && c.outside.every((e) => before.outside.includes(e)), 2000);
    const left = clean.state.outside.filter((e) => !before.outside.includes(e));
    checks.unmount = judged(
      [
        ...(away.ok ? [] : [{ code: 'not_unmounted', message: 'The app stayed on the page after the user left it' }]),
        ...(left.length > 0
          ? [{ code: 'left_behind', message: `After unmount the app left elements in the page: ${left.slice(0, 5).join(', ')}`, selector: left[0] }]
          : []),
        ...s.errors.slice(errorsBefore).filter((e) => e.code === 'uncaught_error').map((e) => ({ ...e, code: 'unmount_error' })),
      ],
      { state: clean.state, before: before.outside },
    );

    await s.launch(app.name);
    const back = await s.mounted('back');
    checks.navigate_away_and_back = { ...judged(back.problems, { state: back.state, varied: back.varied }, [back.shot]), route: app.route };

    checks.deep_link = await deepLink(s, app.route);
  } catch (e) {
    stopped = input.signal.aborted ? 'the time ran out' : (e as Error).message.split('\n')[0]!.slice(0, 500);
  } finally {
    // Before the signal is let go: a page that hangs doesn't answer until it is closed.
    stored = await s.stored();
    input.signal.removeEventListener('abort', abort);
    await s.close();
  }

  // These cover all that ran, so they count only if everything did.
  const { missingFiles, unanswered, answered, appFiles } = s.traffic;
  const open = [...unanswered];
  if (stored.length > 0 || s.errors.length > 0 || !stopped) {
    checks.console_errors = withStorage(stored, s.errors.slice(0, 20), open.length > 0 && s.errors.length > 0, { errors: s.errors, browser_storage: stored });
  }
  if (missingFiles.size > 0 || !stopped) {
    checks.network_errors = judged(
      [...missingFiles].slice(0, 20).map((path) => ({ code: 'missing_file', message: `The app asks for a file that it doesn't have: ${path}` })),
      { missing_files: [...missingFiles], without_fixture: open, answered: [...answered], files: [...appFiles] },
    );
    if (open.length > 0 && missingFiles.size === 0) checks.network_errors.status = 'inconclusive';
  }
  // A second copy in any state is a fault. That there was none takes all of the states.
  const { packages, duplicates, measured } = combine(s.samples, SHARED_PACKAGES);
  if (duplicates.length > 0 || !stopped) {
    checks.shared_packages = judged(
      duplicates.map(({ name, state, loaded }) => ({
        code: 'duplicate_shared_package',
        message: `The page loaded ${loaded.length} copies of ${name} (state "${state}"): ${loaded.map((c) => `${c.version} from the ${c.provider} (${c.from.join(', ')})`).join('; ')}`,
      })),
      { states: s.samples },
    );
    if (duplicates.length === 0 && !measured) checks.shared_packages.status = 'inconclusive';
  }
  return { checks, packages, ...(stopped ? { stopped } : {}) };
}

/**
 * The result of a case that also covers the browser's storage. If `unsure`, `problems` may
 * come from an answer that the verifier couldn't give. A use of the storage is a fault anyway.
 */
export function withStorage(stored: Problem[], problems: Problem[], unsure: boolean, measured: unknown, screenshots: CheckResult['screenshots'] = []): CheckResult {
  if (unsure && stored.length > 0) return judged(stored, measured, screenshots);
  const result = judged([...stored, ...problems], measured, screenshots);
  return unsure ? { ...result, status: 'inconclusive' } : result;
}

/** The shell's bar and its menu stay above the app. */
async function overlays(s: Session): Promise<CheckResult> {
  const bar = await s.probe.covered(['void-nav-bar.shell-nav']);
  const problems: Problem[] = [];
  const covered = (list: typeof bar, what: string) => {
    for (const c of list) {
      if (c.points === 0) problems.push({ code: 'overlay_missing', message: `${what} isn't on the page`, selector: c.selector });
      else if (c.covered > 0) {
        problems.push({ code: 'overlay_covered', message: `${what} is under ${c.by.join(', ')} at ${c.covered} of ${c.points} points`, selector: c.by[0] });
      }
    }
  };
  covered(bar, "The shell's top bar");
  let menu: typeof bar = [];
  const trigger = s.page.locator('.app-launcher__trigger');
  const grid = '.app-launcher__grid';
  // If the app covers the button, the click never arrives, and the bar says so already.
  if (problems.length === 0) {
    await trigger.click();
    await s.page.locator(grid).waitFor();
    await sleep(300);
    menu = await s.probe.covered([grid]);
    covered(menu, "The shell's open app menu");
  }
  const png = await s.picture();
  if (problems.length === 0 || menu.length > 0) {
    await s.page.keyboard.press('Escape');
    await s.page.locator(grid).waitFor({ state: 'hidden' });
  }
  return judged(problems, { bar, menu }, [{ name: 'app-menu', png }]);
}

/** Tab reaches the app from the shell's bar. */
async function keyboard(s: Session): Promise<CheckResult> {
  const { focusable } = await s.probe.focus();
  await s.page.locator('.app-launcher__trigger').focus();
  const unfocused = await s.picture();
  const { scroll } = await s.probe.focus();
  const visited: string[] = [];
  let reached = false;
  for (let i = 0; i < 40 && !reached; i++) {
    await s.page.keyboard.press('Tab');
    const now = await s.probe.focus();
    visited.push(now.element);
    reached = now.inside;
  }
  const shot = { name: 'focus', png: await s.picture() };
  const measured = { focusable, reached, visited };
  if (reached) {
    // Only warnings: whatever goes wrong here, Tab did reach the app.
    const rings = await focusRings(s, unfocused, scroll).catch((e: Error) => ({ controls: e.message.split('\n')[0], warnings: [] }));
    return { ...passed({ ...measured, controls: rings.controls }, [shot]), warnings: rings.warnings };
  }
  if (focusable > 0) {
    return judged([{ code: 'keyboard_unreachable', message: `Tab reaches none of the app's ${focusable} controls` }], measured, [shot]);
  }
  // Nothing to reach: that is no proof that the keyboard works.
  return { status: 'inconclusive', problems: [{ code: 'nothing_focusable', message: 'The app showed no control that takes the keyboard' }], measured, screenshots: [shot] };
}

/** Goes on with Tab through the app, and compares each control with how it looks without the focus. */
async function focusRings(s: Session, unfocused: Buffer, rest: string): Promise<{ controls: unknown[]; warnings: Warning[] }> {
  const { width, height } = s.profile;
  const seen: (NonNullable<FocusState['control']> & { scroll: string; clip: Rect; png?: Buffer })[] = [];
  while (seen.length < MAX_CONTROLS) {
    if (seen.length > 0) await s.page.keyboard.press('Tab');
    const { control, scroll } = await s.focused();
    if (!control || seen.some((c) => c.key === control.key)) break;
    const { rect: r } = control;
    const [x, y] = [Math.max(0, Math.floor(r.x - RING_PAD)), Math.max(0, Math.floor(r.y - RING_PAD))];
    const clip = {
      x, y,
      width: Math.min(width, Math.ceil(r.x + r.width + RING_PAD)) - x,
      height: Math.min(height, Math.ceil(r.y + r.height + RING_PAD)) - y,
    };
    seen.push({ ...control, scroll, clip, ...(control.visible ? { png: await s.part(clip) } : {}) });
  }
  const before = decodePng(unfocused);
  const controls: unknown[] = [];
  const warnings: Warning[] = [];
  for (const { png, clip, scroll, selector, name, visible } of seen) {
    const scrolled = scroll !== rest;
    let changed: number | undefined;
    if (png) {
      // The picture from before Tab doesn't show what was scrolled to since. Tab is done, so the focus can go.
      if (scrolled) await s.probe.focus(scroll);
      changed = changedPixels(decodePng(png), scrolled ? decodePng(await s.part(clip)) : crop(before, clip));
      if (changed < MIN_RING_PIXELS) {
        const n = warnings.length + 1;
        warnings.push({
          code: 'focus_not_visible',
          message: `${selector}${name ? ` "${name}"` : ''} looks the same with and without the keyboard focus`,
          selector,
          ...(n <= MAX_RING_SHOTS ? { shot: { name: `focus-not-visible-${n}`, png } } : {}),
        });
      }
    }
    controls.push({ selector, name, visible, clip, scrolled, changed_pixels: changed });
  }
  // The checks after this one find the app as it was.
  await s.probe.focus(rest);
  return { controls, warnings };
}

/** The user changes the colour scheme in Settings while the app is open. */
async function themeSwitch(s: Session, before: number): Promise<CheckResult> {
  const next = s.profile.scheme === 'dark' ? 'light' : 'dark';
  const { page } = s;
  const old = { name: `before-${next}`, png: await s.picture() };
  const contrast = [await contrastIn(s, s.profile.scheme)];
  await page.locator('.shell-nav void-dropdown-menu-trigger').last().click();
  await page.getByRole('menuitem', { name: 'Settings…' }).click();
  await page.locator(`void-segmented-control[aria-label="Color scheme"] void-segmented-control-item[value="${next}"]`).click();
  const { ok } = await s.until((c) => c.theme === next);
  if (!ok) throw new Error("the shell's Settings didn't change the colour scheme");
  await page.keyboard.press('Escape');
  await page.locator('void-segmented-control[aria-label="Color scheme"]').waitFor({ state: 'hidden' });
  const after = await s.mounted(`after-${next}`);
  contrast.push(await contrastIn(s, next));
  const problems = [...after.problems];
  const change = after.luminance - before;
  if (problems.length === 0 && (next === 'light' ? change < 0.1 : change > -0.1)) {
    problems.push({
      code: 'theme_ignored',
      message: `The app's background doesn't follow the change to ${next}: its brightness went from ${before.toFixed(2)} to ${after.luminance.toFixed(2)}`,
    });
  }
  problems.push(...contrast.flatMap((c) => c.problems));
  const [textBefore, textAfter] = contrast.map((c) => c.measured);
  return {
    ...judged(problems, { to: next, brightness: { before, after: after.luminance }, text: { before: textBefore, after: textAfter } }, [old, after.shot]),
    warnings: contrast.flatMap((c) => c.warnings),
  };
}

/** The texts that can't be read in `scheme`, and as warnings those that are hard to read. */
async function contrastIn(s: Session, scheme: string): Promise<{ problems: Problem[]; warnings: Warning[]; measured: unknown }> {
  const { checked, texts, faint } = await s.probe.contrast();
  const low = lowContrast(faint);
  return {
    problems: texts.map((t) => ({
      code: 'unreadable_text', message: `In ${scheme}, "${t.text}" has a contrast of only ${t.contrast}:1`, selector: t.selector,
    })),
    warnings: low.map((t) => ({
      code: 'low_contrast', message: `In ${scheme}, "${t.text}" has a contrast of ${t.contrast}:1 and needs ${t.required}:1`, selector: t.selector,
    })),
    measured: { scheme, checked, unreadable: texts, low },
  };
}

/** A notification opens the app from another one, and a link opens it in a new page. */
async function deepLink(s: Session, route: string): Promise<CheckResult> {
  const target = `${route}?verifier=deep-link`;
  await s.launch(HOME.name);
  await s.waitForHome();
  await s.page.evaluate((r) => window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: r })), target);
  const opened = await s.mounted('from-notification');
  await s.goto(target);
  const direct = await s.mounted('from-link');
  return {
    ...judged(
      [
        ...opened.problems.map((p) => ({ ...p, message: `Opened by a notification: ${p.message}` })),
        ...direct.problems.map((p) => ({ ...p, message: `Opened by a link: ${p.message}` })),
      ],
      { notification: opened.state, link: direct.state },
      [opened.shot, direct.shot],
    ),
    route: target,
  };
}

const describe = (t: Target) => ('text' in t ? `the text "${t.text}"` : `${t.role}${t.name ? ` "${t.name}"` : ''}`);

/** Follows one journey that the app declares. Its steps can only touch the page. */
export async function runJourney(input: SessionInput, profile: Profile, journey: Journey): Promise<CheckResult> {
  const { app } = input.subject;
  const s = await Session.open(input, profile);
  const abort = () => void s.close();
  input.signal.addEventListener('abort', abort, { once: true });
  const done: string[] = [];
  const problems: Problem[] = [];
  try {
    await s.goto(app.route);
    const start = await s.appears('start');
    problems.push(...start.problems);
    // Dialogs of an app may be anywhere in the page, so the whole page counts.
    const find = (t: Target) =>
      ('text' in t ? s.page.getByText(t.text) : s.page.getByRole(t.role as never, t.name ? { name: t.name } : {})).first();
    for (const [i, step] of problems.length > 0 ? [] : journey.steps.entries()) {
      const what = 'target' in step ? `${step.action} ${describe(step.target)}` : step.action === 'open' ? `open ${step.route}` : `press ${step.key}`;
      try {
        if (step.action === 'open') {
          await s.goto(`${app.route}${step.route === '/' ? '' : step.route}`);
          const { problems: broken } = await s.appears('open');
          if (broken[0]) throw new Error(broken[0].message);
        } else if (step.action === 'press') await s.page.keyboard.press(step.key);
        else if (step.action === 'click') await find(step.target).click({ timeout: 5000 });
        else if (step.action === 'fill') await find(step.target).fill(step.value, { timeout: 5000 });
        else await find(step.target).waitFor({ state: step.action === 'expect_hidden' ? 'hidden' : 'visible', timeout: 5000 });
        done.push(what);
      } catch (e) {
        input.signal.throwIfAborted();
        const { name, message } = e as Error;
        const gone =
          name === 'TimeoutError' && 'target' in step && step.action !== 'expect_hidden' &&
          (await find(step.target).count().catch(() => -1)) === 0;
        problems.push({
          code: gone ? TARGET_NOT_FOUND : 'journey_step',
          message: `Step ${i + 1}, ${what}: ${gone ? 'nothing on the page matches this target' : message.split('\n')[0]}`.slice(0, 1000),
        });
        break;
      }
    }
    const shot = { name: 'end', png: await s.picture() };
    const open = [...s.traffic.unanswered];
    const stored = await s.stored();
    const measured = { steps: done, without_fixture: open, errors: s.errors, browser_storage: stored };
    // Without an answer of its API, neither a failure nor a pass says much.
    return { ...withStorage(stored, [...problems, ...s.errors.slice(0, 20)], open.length > 0, measured, [shot]), route: app.route };
  } finally {
    input.signal.removeEventListener('abort', abort);
    await s.close();
  }
}

/**
 * What Voidable's development checks say about the app's use of its components. In a
 * page of its own: they change how the page works, so no case is measured with them.
 */
export async function runDiagnostics(input: SessionInput, profile: Profile, devScript: string): Promise<string[]> {
  const s = await Session.open(input, profile);
  const abort = () => void s.close();
  input.signal.addEventListener('abort', abort, { once: true });
  const lines = new Set<string>();
  s.page.on('console', (m) => {
    if (m.text().startsWith('[voidable]')) lines.add(m.text().slice(0, 1000));
  });
  try {
    await s.context.addInitScript({ content: devScript });
    await s.goto(HOME.route);
    await s.waitForHome();
    await sleep(500);
    const ofShell = new Set(lines);
    await s.launch(input.subject.app.name);
    await s.appears('diagnostics');
    await sleep(500);
    return [...lines].filter((line) => !ofShell.has(line)).slice(0, 50);
  } finally {
    input.signal.removeEventListener('abort', abort);
    await s.close();
  }
}
