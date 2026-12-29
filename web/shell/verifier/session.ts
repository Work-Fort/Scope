// SPDX-License-Identifier: Apache-2.0
/** One try of the mandatory suite in one profile: a new browser context, as a user would go through the app. */
import type { Browser, BrowserContext, CDPSession, ConsoleMessage, Page } from '@playwright/test';
import type { FileSet } from './digest.ts';
import { FORT, HOME, ORIGIN, serveFort, Traffic, type Subject } from './fort.ts';
import type { Journey, Target } from './journeys.ts';
import { decodePng, summary } from './png.ts';
import { Probe, type ContentState } from './probe.ts';
import { combine, definesVoidable, federated, type PackageSample, type PackageUse, type ShellBuild } from './shared.ts';
import { SHARED_PACKAGES, type Check, type Profile } from './suite.ts';

export interface Problem {
  code: string;
  message: string;
  selector?: string;
}

export interface CheckResult {
  status: 'passed' | 'failed' | 'inconclusive';
  problems: Problem[];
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

  private constructor(input: SessionInput, profile: Profile, context: BrowserContext, page: Page, cdp: CDPSession) {
    this.input = input;
    this.profile = profile;
    this.context = context;
    this.page = page;
    this.probe = new Probe(cdp);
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
    await context.addInitScript((scheme) => {
      // Only the first page: later ones keep what the shell saved.
      if (localStorage.getItem('wf-theme') === null) localStorage.setItem('wf-theme', scheme);
    }, profile.scheme);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const session = new Session(input, profile, context, page, cdp);
    await serveFort(context, input.shell, input.subject, session.traffic);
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
  }

  private onConsole(m: ConsoleMessage): void {
    // Chromium's line about a failed request: the check of the network counts those.
    if (m.type() !== 'error' || m.text().startsWith('Failed to load resource')) return;
    this.errors.push({ code: 'console_error', message: `${m.text()} (${m.location().url})`.slice(0, 1000) });
  }

  private url(route: string): string {
    return `${ORIGIN}/forts/${FORT}${route}`;
  }

  /** Loads a new document. What the one before had loaded says nothing about this one. */
  async goto(route: string): Promise<void> {
    await Promise.all(this.parsing);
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
    input.signal.removeEventListener('abort', abort);
    await s.close();
  }

  // These cover all that ran, so they count only if everything did.
  const { missingFiles, unanswered, answered, appFiles } = s.traffic;
  const open = [...unanswered];
  if (s.errors.length > 0 || !stopped) {
    checks.console_errors = judged(s.errors.slice(0, 20), { errors: s.errors });
    // An error may come from an answer that the verifier couldn't give.
    if (open.length > 0 && s.errors.length > 0) checks.console_errors.status = 'inconclusive';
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
  if (reached) return passed(measured, [shot]);
  if (focusable > 0) {
    return judged([{ code: 'keyboard_unreachable', message: `Tab reaches none of the app's ${focusable} controls` }], measured, [shot]);
  }
  // Nothing to reach: that is no proof that the keyboard works.
  return { status: 'inconclusive', problems: [{ code: 'nothing_focusable', message: 'The app showed no control that takes the keyboard' }], measured, screenshots: [shot] };
}

/** The user changes the colour scheme in Settings while the app is open. */
async function themeSwitch(s: Session, before: number): Promise<CheckResult> {
  const next = s.profile.scheme === 'dark' ? 'light' : 'dark';
  const { page } = s;
  await page.locator('.shell-nav void-dropdown-menu-trigger').last().click();
  await page.getByRole('menuitem', { name: 'Settings…' }).click();
  await page.locator(`void-segmented-control[aria-label="Colour scheme"] void-segmented-control-item[value="${next}"]`).click();
  const { ok } = await s.until((c) => c.theme === next);
  if (!ok) throw new Error("the shell's Settings didn't change the colour scheme");
  await page.keyboard.press('Escape');
  await page.locator('void-segmented-control[aria-label="Colour scheme"]').waitFor({ state: 'hidden' });
  const after = await s.mounted(`after-${next}`);
  const text = await s.probe.unreadable();
  const problems = [...after.problems];
  const change = after.luminance - before;
  if (problems.length === 0 && (next === 'light' ? change < 0.1 : change > -0.1)) {
    problems.push({
      code: 'theme_ignored',
      message: `The app's background doesn't follow the change to ${next}: its brightness went from ${before.toFixed(2)} to ${after.luminance.toFixed(2)}`,
    });
  }
  for (const t of text.texts) {
    problems.push({ code: 'unreadable_text', message: `In ${next}, "${t.text}" has a contrast of only ${t.contrast}:1`, selector: t.selector });
  }
  return judged(problems, { to: next, brightness: { before, after: after.luminance }, text }, [after.shot]);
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
        problems.push({ code: 'journey_step', message: `Step ${i + 1}, ${what}: ${(e as Error).message.split('\n')[0]}`.slice(0, 1000) });
        break;
      }
    }
    const shot = { name: 'end', png: await s.picture() };
    const open = [...s.traffic.unanswered];
    const result = judged([...problems, ...s.errors.slice(0, 20)], { steps: done, without_fixture: open, errors: s.errors }, [shot]);
    // Without an answer of its API, neither a failure nor a pass says much.
    if (open.length > 0) result.status = 'inconclusive';
    return { ...result, route: app.route };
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
