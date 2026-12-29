/**
 * The step logic of the Local WorkFort onboarding wizard (part 1). No DOM and no
 * app here: everything outside goes through {@link WizardDeps}, so the unit
 * tests drive it with fakes.
 *
 * Rules the code keeps (see `docs/design/onboarding-wizard/`):
 * - Nothing runs before "Run Locally" or "Secure Start"; scanning for local servers only
 *   runs when {@link WizardController.scan} is called (a click).
 * - A key lives in memory only, in {@link WizardController.pending}, until
 *   Flow has it. It is never part of {@link WizardState}, the saved wizard
 *   state, an error message or a URL.
 */
import type {
  LocalApplyNetworkResult,
  LocalBootProgress,
  LocalLlmServer,
  LocalNetworkConfig,
  LocalNetworkConfigView,
  LocalPreflightReport,
  LocalStatus,
  LocalToolsRun,
  ProviderSignInResult,
} from '../mobile';
import {
  describeTestFailure,
  type NewProvider,
  type ProviderTestOutcome,
  type SavedProvider,
} from './flow-providers';
import {
  programById,
  providerById,
  connectScreen,
  rowsFor,
  AUTH_KEEPER,
  type ProgramOption,
  type ProgramTools,
  type ProviderOption,
  type ProviderRow,
} from './providers';
import { HiveError, type HiveApi, type SignInSnapshot } from './hive-signin';
import {
  antigravityModel,
  blankView,
  checkAnswer,
  listedModel,
  hiveProblem,
  loginAnswerPayload,
  offeredModels,
  pickAccount,
  reasonText,
  scrub,
  teamDefaultBody,
  SignInTracker,
  SIGN_IN_POLL_MS,
  SIGN_IN_CHECK_SLOW_MS,
  SIGN_IN_SLOW_MS,
  MODELS_WAIT_MS,
  type SignInView,
} from './program-sign-in';

export type Screen =
  | 'welcome'
  | 'local-choice'
  | 'fort-choice'
  | 'provider'
  | 'connect-method'
  | 'connect-key'
  | 'connect-local'
  | 'connect-local-found'
  | 'connect-chatgpt'
  | 'connect-download'
  | 'connect-claude'
  | 'connect-copilot'
  | 'sign-in'
  | 'starting'
  | 'ready'
  | 'fix-engine'
  | 'fix-network'
  | 'proxy';

export type Direction = 'forward' | 'backward';
export type StackPhase = 'idle' | 'checking' | 'starting' | 'ready' | 'failed';

/** Disk Local WorkFort needs (`go/scope/internal/local/stack/preflight.go`). */
export const MIN_DISK_BYTES = 10 * 2 ** 30;

/** The saved wizard state. Holds no secret: only where the person got to. */
export interface PersistedWizardState {
  version: 1;
  /** The container setup was started ("Run Locally" or "Secure Start"). */
  started: boolean;
  providerSaved: boolean;
  skipped: boolean;
  /** The wizard is finished; it never shows again. */
  done: boolean;
  step: 'welcome' | 'provider' | 'ready';
}

export interface ProviderDraft {
  /** The key, in memory only. */
  secret?: string;
  baseUrl?: string;
  model?: string;
}

export interface WizardDeps {
  preflight(): Promise<LocalPreflightReport>;
  init(p: { engineEndpoint: string; portBase: number }): Promise<unknown>;
  start(): Promise<LocalStatus>;
  /** Signs the local user in (Pylon logs them in without a prompt). */
  signIn(): Promise<void>;
  loadState(): Promise<PersistedWizardState | null>;
  saveState(state: PersistedWizardState | null): Promise<void>;
  scanServers(): Promise<LocalLlmServer[]>;
  getNetwork(): Promise<LocalNetworkConfigView>;
  applyNetwork(config: LocalNetworkConfig, keepCredentials: boolean): Promise<LocalApplyNetworkResult>;
  listProviders(): Promise<SavedProvider[]>;
  createProvider(p: NewProvider): Promise<SavedProvider>;
  updateProvider(id: string, patch: Partial<NewProvider>): Promise<SavedProvider>;
  testProvider(id: string): Promise<ProviderTestOutcome>;
  /** Starts the first agent and opens #general. Rejects when the agent did not start. */
  completeOnboarding(): Promise<unknown>;
  /** Opens Local WorkFort without starting the agent. */
  openFort(): void;
  /** Opens #general of Local WorkFort. */
  openGeneral(): void;
  /** Opens the app of Local WorkFort that sets up projects. */
  openNewProject(): Promise<void>;
  /** Today's way of adding a fort. */
  openTeamFort(): void;
  /** Starts WorkFort without containers. Absent while this app cannot do that: "Run Locally" then offers no choice. */
  startQuickLocal?: () => void;
  /** Opens the page that creates a WorkFort Cloud Fort. Absent where a store forbids offering accounts. */
  openCloudCreate?: () => void;
  /** `local_status`: which keepers this install has. */
  localStatus(): Promise<LocalStatus>;
  /** `local_download_tools` for `antigravity`, `claude` or `github_copilot`. */
  downloadTools(kind: ProgramTools['kind']): Promise<LocalToolsRun>;
  /** Hive's catalog (accounts, sign-in, models, team default). */
  hive: HiveApi;
  /** Encrypts to an `age1...` key (`seal.ts`). */
  seal(params: { publicKey: string; content: string }): Promise<string>;
  /** Calls back for each `local://boot-progress` event; returns the unsubscribe. */
  /** Signs a ChatGPT account in through the person's browser. Never rejects; a new call ends the one before. */
  signInChatGpt(account: string): Promise<ProviderSignInResult>;
  cancelChatGpt(): void;
  onBootProgress(handler: (p: LocalBootProgress) => void): Promise<() => void>;
}

export interface Blocker {
  title: string;
  text: string;
}

export interface ScanState {
  status: 'idle' | 'scanning' | 'done';
  servers: LocalLlmServer[];
  /** Set after a scan that found nothing, or failed. */
  note: string | null;
}

export type OpenState = 'idle' | 'opening' | 'failed';

export interface WizardState {
  /** False until the saved state is read. */
  ready: boolean;
  /** The wizard was finished before; show nothing. */
  finished: boolean;
  screen: Screen;
  direction: Direction;
  canGoBack: boolean;
  /** `fort-choice` offers a new WorkFort Cloud Fort. */
  cloudCreate: boolean;
  stack: StackPhase;
  /** 0 to 100. */
  progress: number;
  detail: string;
  blocker: Blocker | null;
  /** What failed, for `fix-network`. */
  networkError: string | null;
  providerId: string | null;
  /** The reason a provider did not work; shown on its form. */
  formError: string | null;
  providerPhase: 'none' | 'saving' | 'testing' | 'saved';
  /** The model the provider did not know: shows the extra Model field on the key form. */
  modelPrompt: string | null;
  providerSaved: boolean;
  skipped: boolean;
  scan: ScanState;
  /** Fields the connect-local form takes over from a found server. */
  prefill: { address: string; model: string } | null;
  open: OpenState;
  openError: string | null;
  /** The rows of the provider screen, each with the ways to connect this install offers. */
  rows: ProviderRow[];
  /** The row chosen last: what `connect-method` is about. */
  rowId: ProviderRow['id'] | null;
  /** What the progress screen is doing for a sign-in provider. */
  step: string | null;
  /** The sign-in screen; secrets inside, never saved. */
  signIn: SignInView | null;
  proxyError: string | null;
  proxyBusy: boolean;
  network: LocalNetworkConfigView | null;
}

/** The order of `local://boot-progress` steps, for the bar. */
const BOOT_STEPS = ['pull', 'network', 'volumes', 'local_init', 'seed', 'start', 'health', 'seed_cleanup', 'register'];

const NETWORK_FAILURE =
  /x509|certificate|tls|proxy|no such host|dial tcp|i\/o timeout|timed out|connection (refused|reset)|network is unreachable|unreachable|pull(ing)? |lookup /i;

/** True when an error from the stack looks like a failed connection. */
export function looksLikeNetworkFailure(message: string): boolean {
  return NETWORK_FAILURE.test(message);
}

/** The base URL Flow gets for an OpenAI-compatible server typed by hand. */
export function normalizeBaseUrl(raw: string): string {
  const text = raw.trim();
  if (!text) return text;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    if (url.pathname === '' || url.pathname === '/') url.pathname = '/v1';
    return url.toString().replace(/\/$/, '');
  } catch {
    return text;
  }
}

function message(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message);
  return 'Something went wrong.';
}

const FAILURE_SCREENS: readonly Screen[] = ['fix-engine', 'fix-network'];
/** The screens before the setup: how and where to run WorkFort. */
const CHOICE_SCREENS: readonly Screen[] = ['welcome', 'local-choice', 'fort-choice'];

export class WizardController {
  private s: WizardState = {
    ready: false,
    finished: false,
    screen: 'welcome',
    direction: 'forward',
    canGoBack: false,
    cloudCreate: false,
    stack: 'idle',
    progress: 0,
    detail: '',
    blocker: null,
    networkError: null,
    providerId: null,
    formError: null,
    providerPhase: 'none',
    modelPrompt: null,
    providerSaved: false,
    skipped: false,
    scan: { status: 'idle', servers: [], note: null },
    prefill: null,
    open: 'idle',
    openError: null,
    rows: rowsFor(null),
    rowId: null,
    step: null,
    signIn: null,
    proxyError: null,
    proxyBusy: false,
    network: null,
  };
  private listeners = new Set<(s: WizardState) => void>();
  private history: Screen[] = [];
  private started = false;
  private done = false;
  /** The provider to save once the stack is up. Memory only. */
  private pendingProvider: { option: ProviderOption; draft: ProviderDraft } | null = null;
  private waitingFor: 'ready' | 'return' | null = null;
  private resumeScreen: Screen = 'provider';
  private proxyReturn: Screen = 'provider';
  /** Where to go when Proxy settings closes, if something finished meanwhile. */
  private deferred: { screen: Screen; direction: Direction; push: boolean } | null = null;
  /** The hosted provider was unreachable: `fix-network` retries its test. */
  private providerUnreachable = false;
  private booting: Promise<void> | null = null;
  private unlisten: (() => void) | null = null;
  private disposed = false;
  /** The connection of a subscription that is under way. */
  private program: ProgramRun | null = null;

  constructor(private readonly deps: WizardDeps) {
    this.s.cloudCreate = !!deps.openCloudCreate;
  }

  get state(): WizardState {
    return this.s;
  }

  /** The key and fields of the provider that waits for the stack; for tests only. */
  get pending(): { option: ProviderOption; draft: ProviderDraft } | null {
    return this.pendingProvider;
  }

  subscribe(fn: (s: WizardState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  dispose(): void {
    this.disposed = true;
    this.endProgram();
    this.unlisten?.();
    this.unlisten = null;
    this.listeners.clear();
  }

  private set(patch: Partial<WizardState>): void {
    this.s = { ...this.s, ...patch, canGoBack: this.canBack(patch.screen ?? this.s.screen) };
    for (const fn of this.listeners) fn(this.s);
  }

  private canBack(screen: Screen): boolean {
    if (screen === 'proxy') return true;
    return !['welcome', 'starting', 'ready'].includes(screen) && this.history.length > 0;
  }

  private go(screen: Screen, direction: Direction = 'forward', push = true): void {
    if (screen === this.s.screen) return;
    const from = this.s.screen;
    // Back never lands on the progress screen or a failure screen.
    const keep = from !== 'starting' && !FAILURE_SCREENS.includes(from);
    if (push && direction === 'forward' && keep && this.history[this.history.length - 1] !== from) {
      this.history.push(from);
    }
    this.set({ screen, direction });
  }

  /**
   * Goes to a screen once something finished in the background. While Proxy
   * settings is open the person stays on it (they may be typing); the move
   * happens when they leave.
   */
  private land(screen: Screen, direction: Direction = 'forward', push = true): void {
    if (this.s.screen === 'proxy') {
      this.deferred = { screen, direction, push };
      return;
    }
    this.go(screen, direction, push);
  }

  private unwindLand(screen: Screen): void {
    if (this.s.screen === 'proxy') {
      this.deferred = { screen, direction: 'backward', push: false };
      return;
    }
    this.unwindTo(screen);
  }

  /** Back to an earlier screen of this path, dropping the screens after it. */
  private unwindTo(screen: Screen): void {
    const at = this.history.lastIndexOf(screen);
    if (at >= 0) this.history.length = at;
    this.go(screen, 'backward', false);
  }

  // ── Start and resume ──────────────────────────────────────────────────

  /** Reads the saved state and, if setup was already started, resumes it. */
  async init(): Promise<void> {
    let saved: PersistedWizardState | null = null;
    try {
      saved = await this.deps.loadState();
    } catch {
      saved = null;
    }
    if (this.disposed) return;
    if (saved?.done) {
      this.done = true;
      this.set({ ready: true, finished: true });
      return;
    }
    if (!saved?.started) {
      this.set({ ready: true });
      return;
    }
    this.started = true;
    void this.refreshRows();
    this.set({ providerSaved: saved.providerSaved, skipped: saved.skipped });
    if (saved.providerSaved || saved.skipped) {
      this.waitingFor = 'ready';
      this.set({ ready: true, screen: 'starting', direction: 'forward' });
    } else {
      this.set({ ready: true, screen: 'provider', direction: 'forward' });
    }
    void this.boot();
  }

  /** "Run Locally": asks how, but only when there is a choice. */
  runLocally(): void {
    if (this.deps.startQuickLocal) this.go('local-choice');
    else this.startLocal();
  }

  /** "Secure Start", in containers: the first thing that runs. */
  startLocal(): void {
    if (!CHOICE_SCREENS.includes(this.s.screen) && this.started) return;
    this.go('provider');
    if (this.started) return;
    this.started = true;
    this.persist();
    void this.refreshRows();
    void this.boot();
  }

  /** "Continue with Quick Start", without containers. */
  startQuick(): void {
    this.deps.startQuickLocal?.();
  }

  /** "New or Existing Fort". */
  chooseFort(): void {
    this.go('fort-choice');
  }

  /** "Create a WorkFort Cloud Fort". */
  createCloudFort(): void {
    this.deps.openCloudCreate?.();
  }

  /** "Sign in to an Existing Fort". */
  teamFort(): void {
    this.deps.openTeamFort();
  }

  // ── The stack, in the background ──────────────────────────────────────

  private async boot(): Promise<void> {
    if (this.booting) return this.booting;
    this.booting = this.runBoot().finally(() => {
      this.booting = null;
    });
    return this.booting;
  }

  private progress(p: LocalBootProgress): void {
    if (this.s.stack === 'ready' || this.s.stack === 'failed') return;
    const at = BOOT_STEPS.indexOf(p.step);
    const done = p.status === 'done' ? 1 : 0;
    const fraction = at < 0 ? (p.step === 'done' ? 1 : 0) : (at + done) / BOOT_STEPS.length;
    // Never goes backwards; stays below 100 until the stack is ready.
    const progress = Math.max(this.s.progress, Math.min(95, Math.round(10 + fraction * 85)));
    this.set({ progress, detail: p.message });
  }

  private async runBoot(): Promise<void> {
    this.set({ stack: 'checking', progress: Math.max(this.s.progress, 5), detail: '', blocker: null, networkError: null });
    try {
      this.unlisten?.();
      this.unlisten = await this.deps.onBootProgress((p) => this.progress(p));
    } catch {
      this.unlisten = null;
    }
    try {
      const report = await this.deps.preflight();
      const blocker = preflightBlocker(report);
      if (blocker) return this.fail({ blocker });
      this.set({ stack: 'starting', progress: Math.max(this.s.progress, 10) });
      if (report.initialized) {
        await this.deps.start();
      } else {
        await this.deps.init({
          engineEndpoint: report.engine_endpoint ?? '',
          portBase: report.port_block?.base ?? 0,
        });
      }
      await this.deps.signIn();
    } catch (err) {
      const text = message(err);
      if (looksLikeNetworkFailure(text)) return this.fail({ networkError: text });
      return this.fail({ blocker: { title: 'WorkFort could not start', text } });
    } finally {
      this.unlisten?.();
      this.unlisten = null;
    }
    if (this.disposed) return;
    this.set({ stack: 'ready', progress: 100, detail: '', blocker: null, networkError: null });
    // Look again: a fresh install has its keepers' status only now.
    await this.refreshRows();
    await this.afterStackReady();
  }

  private fail(f: { blocker?: Blocker; networkError?: string }): void {
    if (this.disposed) return;
    const screen: Screen = f.blocker ? 'fix-engine' : 'fix-network';
    if (!FAILURE_SCREENS.includes(this.s.screen) && this.s.screen !== 'proxy') {
      this.resumeScreen = ['starting', 'ready', ...CHOICE_SCREENS].includes(this.s.screen) ? 'provider' : this.s.screen;
    }
    this.deferred = null;
    this.set({
      stack: 'failed',
      blocker: f.blocker ?? null,
      networkError: f.networkError ?? null,
    });
    if (this.s.screen !== 'proxy') this.go(screen);
    if (f.networkError && !this.s.network) void this.loadNetwork();
  }

  /** "Try again" on a failure screen. */
  async retry(): Promise<void> {
    const run = this.program;
    if (run?.downloadFailed && this.s.stack !== 'failed') {
      // The download of the tools failed: repeat it.
      run.downloadFailed = false;
      this.set({ networkError: null, step: `Downloading ${run.option.product}` });
      this.go('starting');
      await this.runProgram();
      return;
    }
    if (this.providerUnreachable && this.pendingProvider && this.s.stack !== 'failed') {
      // The hosted provider could not be reached: test it again with the same key.
      this.providerUnreachable = false;
      this.set({ networkError: null });
      this.go('starting');
      await this.saveProvider();
      return;
    }
    if (this.s.stack !== 'failed') return;
    if (this.waitingFor !== 'ready' && !this.pendingProvider && !this.program) this.waitingFor = 'return';
    this.go('starting');
    await this.boot();
  }

  private async afterStackReady(): Promise<void> {
    if (this.program) return this.runProgram();
    if (this.pendingProvider) return this.saveProvider();
    if (this.waitingFor === 'ready') {
      this.waitingFor = null;
      this.history.length = 0;
      this.land('ready', 'forward', false);
      this.persist();
    } else if (this.waitingFor === 'return' && (this.s.screen === 'starting' || this.s.screen === 'proxy')) {
      this.waitingFor = null;
      this.land(this.resumeScreen, 'backward', false);
    }
  }

  // ── Choosing a provider ───────────────────────────────────────────────

  /** A row on the provider screen: goes straight on, and asks how to connect only when there is a choice. */
  choose(rowId: string): void {
    const row = this.s.rows.find((r) => r.id === rowId);
    if (!row) return;
    this.set({ rowId: row.id });
    if (row.subscription && row.direct) this.go('connect-method');
    else if (row.subscription) this.openProgram(row.subscription);
    else if (row.direct) this.openDirect(row.direct);
  }

  /** A row on the "How do you want to connect?" screen. */
  connectWith(method: 'subscription' | 'key'): void {
    const row = this.s.rows.find((r) => r.id === this.s.rowId);
    if (!row || this.s.screen !== 'connect-method') return;
    if (method === 'key' && row.direct) this.openDirect(row.direct);
    if (method === 'subscription' && row.subscription) this.openProgram(row.subscription);
  }

  private openProgram(option: ProgramOption): void {
    this.set({ providerId: option.id, formError: null, modelPrompt: null, prefill: null, signIn: null });
    this.go(option.screen);
  }

  private openDirect(option: ProviderOption): void {
    this.set({
      providerId: option.id,
      formError: null,
      modelPrompt: null,
      prefill: null,
      scan: { status: 'idle', servers: [], note: null },
    });
    this.go(connectScreen(option));
  }

  /** Enter or Next on the key screen. */
  submitKey(secret: string, model?: string): void {
    const option = providerById(this.s.providerId);
    if (!option) return;
    const key = secret.trim();
    if (!key) {
      this.set({ formError: 'Paste the API key first.' });
      return;
    }
    const typedModel = this.s.modelPrompt !== null ? model?.trim() : undefined;
    if (this.s.modelPrompt !== null && !typedModel) {
      this.set({ formError: 'Enter the name of the model.' });
      return;
    }
    this.submitProvider(option, { secret: key, baseUrl: option.baseUrl, model: typedModel || option.model });
  }

  /** Next on the local model form. */
  submitLocal(form: { address: string; key: string; model: string }): void {
    const option = providerById('local');
    if (!option) return;
    const address = form.address.trim();
    const model = form.model.trim();
    if (!address) return this.set({ formError: 'Enter the address of the server.' });
    if (!model) return this.set({ formError: 'Enter the name of the model.' });
    this.set({ providerId: 'local' });
    this.submitProvider(option, {
      baseUrl: normalizeBaseUrl(address),
      model,
      secret: form.key.trim() || undefined,
    });
  }

  /** A server in the scan result: connects and goes on at once. */
  chooseServer(server: LocalLlmServer): void {
    const option = providerById('local');
    if (!option) return;
    const model = server.models[0];
    if (!model) {
      this.set({
        prefill: { address: server.openai_base_url, model: '' },
        formError: 'That server has no models yet. Enter the name of one.',
      });
      this.unwindTo('connect-local');
      return;
    }
    this.set({ providerId: 'local' });
    this.submitProvider(option, { baseUrl: server.openai_base_url, model });
  }

  private submitProvider(option: ProviderOption, draft: ProviderDraft): void {
    this.pendingProvider = { option, draft };
    this.waitingFor = null;
    this.set({ formError: null, providerPhase: 'none' });
    this.go('starting');
    if (this.s.stack === 'ready') void this.saveProvider();
    else if (this.s.stack === 'failed') this.go(this.s.blocker ? 'fix-engine' : 'fix-network');
  }

  private async saveProvider(): Promise<void> {
    const pending = this.pendingProvider;
    if (!pending) return;
    const { option, draft } = pending;
    const body: NewProvider = {
      name: option.flowName,
      kind: option.kind,
      model: draft.model ?? option.model ?? '',
      ...(draft.baseUrl ? { base_url: draft.baseUrl } : {}),
      ...(draft.secret ? { secret: draft.secret } : {}),
    };
    try {
      this.set({ providerPhase: 'saving', detail: 'Saving the provider' });
      const existing = (await this.deps.listProviders()).find((p) => p.name === body.name);
      const saved = existing
        ? await this.deps.updateProvider(existing.id, withoutKind(body))
        : await this.deps.createProvider(body);
      this.set({ providerPhase: 'testing', detail: 'Testing the provider' });
      const outcome = await this.deps.testProvider(saved.id);
      if (outcome.result !== 'ok') {
        return this.providerFailed(option, describeTestFailure(outcome.result, outcome.model ?? body.model), {
          result: outcome.result,
          model: outcome.model ?? body.model,
        });
      }
    } catch (err) {
      return this.providerFailed(option, message(err));
    }
    if (this.disposed) return;
    // Flow has it: the key is not kept anywhere in the page.
    this.pendingProvider = null;
    this.waitingFor = null;
    this.history.length = 0;
    this.set({
      providerPhase: 'saved',
      providerSaved: true,
      skipped: false,
      detail: '',
      formError: null,
      modelPrompt: null,
      prefill: null,
    });
    this.land('ready', 'forward', false);
    this.persist();
  }

  private providerFailed(
    option: ProviderOption,
    reason: string,
    test?: { result: string; model?: string },
  ): void {
    if (this.disposed) return;
    const hosted = option.connect === 'key';
    if (hosted && test?.result === 'unreachable') {
      // Keep the key in memory; Try again tests the provider again.
      this.providerUnreachable = true;
      this.set({ providerPhase: 'none', detail: '', networkError: reason });
      this.land('fix-network');
      if (!this.s.network) void this.loadNetwork();
      return;
    }
    this.pendingProvider = null;
    this.set({
      providerPhase: 'none',
      formError: reason,
      detail: '',
      // The key was fine but the model is not available: ask for another one.
      modelPrompt: hosted && test?.result === 'model_not_found' ? (test.model ?? '') : this.s.modelPrompt,
    });
    // Back to the form, with what the user typed still there.
    this.unwindLand(hosted ? 'connect-key' : 'connect-local');
  }

  // ── Subscriptions: download, sign in, choose the model ───────────────

  /** Looks at the keepers of this install and shows or hides the subscriptions. */
  private async refreshRows(): Promise<void> {
    let status: LocalStatus | null = null;
    try {
      status = await this.deps.localStatus();
    } catch {
      status = null;
    }
    if (this.disposed) return;
    const rows = rowsFor(status);
    const same =
      rows.length === this.s.rows.length &&
      rows.every((r, i) => r.id === this.s.rows[i].id && r.subscription === this.s.rows[i].subscription);
    if (!same) this.set({ rows });
  }

  /** "Download & Sign In" or "Continue with ChatGPT" on a connect screen. Nothing was downloaded before this click. */
  downloadAndSignIn(): void {
    const option = programById(this.s.providerId);
    if (!option || this.program || this.s.screen !== option.screen) return;
    this.program = { option, downloadFailed: false, running: false, done: false };
    this.waitingFor = null;
    this.set({
      formError: null,
      signIn: null,
      step: 'Waiting for WorkFort to get ready',
    });
    this.go('starting');
    if (this.s.stack === 'ready') void this.runProgram();
    else if (this.s.stack === 'failed') this.go(this.s.blocker ? 'fix-engine' : 'fix-network');
  }

  private alive(run: ProgramRun): boolean {
    return !this.disposed && this.program === run;
  }

  /** Back to the connect screen with a reason. */
  private backToConnect(run: ProgramRun, reason: string): void {
    if (!this.alive(run)) return;
    this.program = null;
    this.set({ formError: reason, step: null, signIn: null });
    this.unwindLand(run.option.screen);
  }

  private async runProgram(): Promise<void> {
    const run = this.program;
    if (!run || run.running) return;
    run.running = true;
    try {
      const { option } = run;
      if (option.download) this.set({ step: `Downloading ${option.product}` });
      const failure = option.download ? await this.downloadFailure(option.download) : null;
      if (!this.alive(run)) return;
      if (failure) {
        run.downloadFailed = true;
        this.set({ networkError: failure, step: null });
        this.land('fix-network');
        if (!this.s.network) void this.loadNetwork();
        return;
      }
      this.set({ networkError: null, step: 'Reading the sign-in settings' });
      let keeper = '';
      let team = '';
      try {
        const settings = await this.deps.hive.settings();
        const named = option.keeper === AUTH_KEEPER ? settings.default_keeper : settings.default_login_keeper;
        keeper = (named ?? '').trim();
        team = (settings.local_worker_team_id ?? '').trim();
      } catch (err) {
        if (!this.alive(run)) return;
        return this.backToConnect(run, hiveProblem(err, 'WorkFort could not read the sign-in settings.'));
      }
      if (!this.alive(run)) return;
      if (!keeper || !team) {
        return this.backToConnect(
          run,
          'Sign-in is not ready on this computer yet. Wait a moment, then try again.',
        );
      }
      run.team = team;
      this.set({ step: `Setting up the ${option.product} account` });
      let before: SignInSnapshot;
      try {
        run.account = await pickAccount(this.deps.hive, option, keeper);
        before = await this.deps.hive.getSignIn(run.account);
        // The ChatGPT keeper opens its request by itself: there is nothing to start.
        if (option.id !== 'chatgpt' && !(before.state === 'connected' && before.connected)) {
          await this.deps.hive.startSignIn(run.account);
        }
      } catch (err) {
        if (!this.alive(run)) return;
        return this.backToConnect(run, hiveProblem(err, `WorkFort could not set up the ${option.product} sign-in.`));
      }
      if (!this.alive(run)) return;
      if (before.state === 'connected' && before.connected) {
        this.set({ step: 'Choosing the model' });
        return await this.finishProgram(run);
      }
      if (option.id === 'chatgpt') {
        this.set({ step: null, signIn: { ...blankView(option.product), preparing: true } });
        this.land('sign-in');
        void this.followChatGpt(run);
        return;
      }
      run.tracker = new SignInTracker(option.product, Date.now());
      this.set({ step: null, signIn: blankView(option.product, run.tracker.answerEpoch) });
      this.land('sign-in');
      void this.pollSignIn(run);
    } finally {
      run.running = false;
    }
  }

  /** The error of a download, or null when every tool arrived. */
  private async downloadFailure(wanted: ProgramTools): Promise<string | null> {
    let out: LocalToolsRun;
    try {
      out = await this.deps.downloadTools(wanted.kind);
    } catch (err) {
      return message(err);
    }
    // The call can succeed while one tool failed: look at each of them.
    const tools = out.outcome?.tools ?? [];
    const bad = tools.filter((t) => !t.ok);
    const missing = wanted.names.filter((name) => !tools.some((t) => t.name === name && t.ok));
    if (out.exit_code === 0 && out.outcome?.ok !== false && bad.length === 0 && missing.length === 0) return null;
    const names = bad.length > 0 ? bad.map((t) => t.name) : missing;
    const hint = bad.find((t) => t.recovery)?.recovery;
    return `WorkFort could not download ${names.join(' and ')}.${hint ? ` ${hint}` : ''}`;
  }

  // The ChatGPT sign-in: the app opens the browser and delivers the result

  /** Waits for the keeper's request, signs in through the browser, then waits for the keeper to confirm. */
  private async followChatGpt(run: ProgramRun): Promise<void> {
    const attempt = (run.attempt = (run.attempt ?? 0) + 1);
    const current = () => this.alive(run) && !run.done && run.attempt === attempt;
    const show = (patch: Partial<SignInView>) => this.set({ signIn: { ...blankView(run.option.product), ...patch } });
    const account = run.account as string;
    let since = Date.now();
    let delivered = false;
    show({ preparing: true });
    while (current()) {
      let snap: SignInSnapshot | null = null;
      try {
        snap = await this.deps.hive.getSignIn(account);
      } catch (err) {
        if (!current()) return;
        // Anything but a refusal may pass: keep asking.
        if (err instanceof HiveError && err.status === 403) return show({ failedReason: hiveProblem(err, '') });
      }
      if (!current()) return;
      if (snap?.state === 'connected' && snap.connected) return this.finishProgram(run);
      if (snap && delivered && snap.state !== 'waiting_for_receiver') {
        return show({
          failedReason: reasonText(snap.reason) || 'The sign-in was not confirmed.',
          stillWorks: snap.connected,
        });
      }
      if (snap && !delivered && snap.request) {
        show({ inBrowser: true });
        const result = await this.deps.signInChatGpt(account);
        if (!current()) return;
        if (result.status !== 'delivered') {
          return show({
            failedReason:
              result.status === 'cancelled' ? 'The sign-in was cancelled.' : result.reason || 'The app could not sign in.',
            stillWorks: snap.connected,
          });
        }
        delivered = true;
        since = Date.now();
        show({ checking: true });
        continue;
      }
      if (snap && !delivered && snap.state === 'failed' && snap.reason) {
        // The keeper says why it opens no request.
        return show({ failedReason: reasonText(snap.reason), stillWorks: snap.connected });
      }
      const waited = Date.now() - since;
      if (delivered) show({ checking: true, checkingSlow: waited >= SIGN_IN_CHECK_SLOW_MS });
      else show({ preparing: true, slow: waited >= SIGN_IN_SLOW_MS });
      await new Promise<void>((resolve) => {
        run.wake = resolve;
        run.timer = setTimeout(resolve, SIGN_IN_POLL_MS);
      });
    }
  }

  // The sign-in screen

  private signInOpen(run: ProgramRun): boolean {
    return this.alive(run) && !run.done && this.s.screen === 'sign-in' && !!run.tracker;
  }

  /** Reads the sign-in now and again every 3 seconds, while its screen is open. */
  private async pollSignIn(run: ProgramRun): Promise<void> {
    if (run.polling) return;
    run.polling = true;
    try {
      while (this.signInOpen(run)) {
        await this.readSignIn(run);
        if (!this.signInOpen(run)) break;
        await new Promise<void>((resolve) => {
          run.wake = resolve;
          run.timer = setTimeout(resolve, SIGN_IN_POLL_MS);
        });
        clearTimeout(run.timer);
        run.wake = undefined;
      }
    } finally {
      run.polling = false;
    }
  }

  private async readSignIn(run: ProgramRun): Promise<void> {
    const tracker = run.tracker;
    if (!tracker || !run.account) return;
    let snap: SignInSnapshot;
    try {
      snap = await this.deps.hive.getSignIn(run.account);
    } catch (err) {
      if (this.signInOpen(run) && err instanceof HiveError && err.status === 403) {
        this.patchSignIn(run, { error: hiveProblem(err, '') });
      }
      return;
    }
    if (!this.signInOpen(run)) return;
    this.applySnapshot(run, snap);
  }

  /** Decides what the screen shows from an answer of Hive. */
  private applySnapshot(run: ProgramRun, snap: SignInSnapshot): void {
    const tracker = run.tracker;
    if (!tracker) return;
    const decision = tracker.observe(snap, Date.now());
    if (decision.done) {
      this.set({ signIn: blankView(run.option.product, tracker.answerEpoch) });
      void this.finishProgram(run);
      return;
    }
    const keep = this.s.signIn;
    const key = [
      tracker.requestId,
      snap.state,
      snap.reason ?? '',
      decision.view.expired,
      decision.view.checking,
      decision.view.failedReason ?? '',
    ].join('|');
    run.lastKey = key;
    // An old error (409, 403, ...) goes when the sign-in changes. After a 409
    // the first answer is the state the error explains: it is kept.
    let error = keep?.error ?? null;
    if (error) {
      if (run.errorKey === ADOPT) run.errorKey = key;
      else if (run.errorKey !== key) error = null;
    }
    this.set({
      signIn: { ...decision.view, busy: keep?.busy ?? false, error },
    });
  }

  private patchSignIn(run: ProgramRun, patch: Partial<SignInView>, adopt = false): void {
    if (patch.error) run.errorKey = adopt ? ADOPT : run.lastKey;
    const view = this.s.signIn ?? blankView(run.option.product);
    this.set({ signIn: { ...view, ...patch } });
  }

  private wakePoll(run: ProgramRun): void {
    run.wake?.();
  }

  /** "Try again" or "Start again": a new start; the old link and what was typed are dropped. */
  async signInTryAgain(): Promise<void> {
    const run = this.program;
    if (run?.option.id === 'chatgpt' && !run.done) {
      // Ends the wait of the attempt before; the app ends its browser sign-in.
      clearTimeout(run.timer);
      return this.followChatGpt(run);
    }
    if (!run?.tracker || !run.account || this.s.signIn?.busy) return;
    this.patchSignIn(run, { busy: true, error: null });
    try {
      await this.deps.hive.startSignIn(run.account);
    } catch (err) {
      if (!this.alive(run)) return;
      const conflict = err instanceof HiveError && err.status === 409;
      this.patchSignIn(run, {
        busy: false,
        error: conflict
          ? 'The sign-in changed while you were waiting. Here is where it stands now.'
          : hiveProblem(err, 'The sign-in could not be started.'),
      }, conflict);
      if (conflict) this.wakePoll(run);
      return;
    }
    if (!this.alive(run)) return;
    run.tracker.restart(Date.now());
    this.set({ signIn: { ...blankView(run.option.product, run.tracker.answerEpoch), preparing: true } });
    this.wakePoll(run);
    if (!run.polling) void this.pollSignIn(run);
  }

  /** "Continue" with the code (or the address) the person typed. */
  async submitSignInAnswer(raw: string): Promise<void> {
    const run = this.program;
    const tracker = run?.tracker;
    if (!run || !tracker || !run.account || this.s.signIn?.busy) return;
    const request = tracker.answerable(Date.now());
    if (!request) return;
    const checked = checkAnswer(raw);
    if (checked.error !== undefined) return this.patchSignIn(run, { error: checked.error });
    const answer = checked.answer;
    const secrets = [answer, request.url, request.user_code];
    this.patchSignIn(run, { busy: true, error: null });
    try {
      const sealed = await this.deps.seal({
        publicKey: request.public_key,
        content: loginAnswerPayload(request, answer),
      });
      if (!this.alive(run)) return;
      if (tracker.requestId !== request.request_id) {
        // A new link appeared meanwhile: the answer is for the old one.
        return this.patchSignIn(run, { busy: false });
      }
      await this.deps.hive.postSealed(run.account, { request_id: request.request_id, sealed });
    } catch (err) {
      if (!this.alive(run)) return;
      const conflict = err instanceof HiveError && err.status === 409;
      this.patchSignIn(run, {
        busy: false,
        error: conflict
          ? 'That link has changed or run out, so the code was not accepted. Here is where it stands now.'
          : scrub(hiveProblem(err, 'The code could not be sent.'), secrets),
      }, conflict);
      if (conflict) this.wakePoll(run);
      return;
    }
    if (!this.alive(run)) return;
    tracker.markSent(request.request_id, Date.now());
    const decision = tracker.reobserve(Date.now());
    if (decision && !decision.done) this.set({ signIn: { ...decision.view, busy: false, error: null } });
    else this.patchSignIn(run, { busy: false });
  }

  /** "Continue with it" after a failed attempt while the earlier sign-in still works. */
  async continueWithCurrentSignIn(): Promise<void> {
    const run = this.program;
    if (!run || !this.s.signIn?.stillWorks) return;
    await this.finishProgram(run);
  }

  /** "Try again" after the model could not be chosen or saved: no new sign-in. */
  async retryFinish(): Promise<void> {
    const run = this.program;
    if (!run || !this.s.signIn?.finishError) return;
    await this.finishProgram(run);
  }

  // The model, then ready

  private async finishProgram(run: ProgramRun): Promise<void> {
    if (!this.alive(run) || run.finishing) return;
    run.finishing = true;
    run.done = true; // stops reading the sign-in
    this.wakePoll(run);
    const product = run.option.product;
    this.set({ signIn: { ...blankView(product), finishing: true } });
    try {
      const model = await this.chooseModel(run);
      if (!this.alive(run)) return;
      await this.saveTeamDefault(run, model);
    } catch (err) {
      if (!this.alive(run)) return;
      this.set({ signIn: { ...blankView(product), finishError: hiveProblem(err, 'The model could not be saved.') } });
      this.land('sign-in');
      return;
    } finally {
      run.finishing = false;
    }
    if (!this.alive(run)) return;
    this.program = null;
    this.history.length = 0;
    this.set({
      step: null,
      signIn: null,
      providerPhase: 'saved',
      providerSaved: true,
      skipped: false,
      formError: null,
    });
    this.land('ready', 'forward', false);
    this.persist();
  }

  private async chooseModel(run: ProgramRun): Promise<string> {
    if (run.option.id === 'antigravity') {
      // The keeper reports no models for Antigravity: use the constant.
      return antigravityModel();
    }
    const account = run.account as string;
    const deadline = Date.now() + MODELS_WAIT_MS;
    for (;;) {
      let listed: string[] = [];
      try {
        listed = offeredModels(await this.deps.hive.listModels(account));
      } catch (err) {
        // A 403 or a broken answer is not "no list yet".
        if (err instanceof HiveError && err.status !== 404) throw err;
      }
      if (!this.alive(run)) return '';
      if (listed.length > 0) return listedModel(run.option, listed);
      if (Date.now() + SIGN_IN_POLL_MS > deadline) return listedModel(run.option, []);
      await new Promise<void>((resolve) => setTimeout(resolve, SIGN_IN_POLL_MS));
    }
  }

  private async saveTeamDefault(run: ProgramRun, model: string): Promise<void> {
    const team = run.team as string;
    const existing = await this.deps.hive.getTeamProfile(team);
    await this.deps.hive.putTeamProfile(team, teamDefaultBody(existing, run.account as string, model));
  }

  /** Stops the connection under way and drops what it holds. */
  private endProgram(): void {
    const run = this.program;
    if (!run) return;
    this.program = null;
    if (run.option.id === 'chatgpt' && this.s.signIn?.inBrowser) this.deps.cancelChatGpt();
    run.done = true;
    clearTimeout(run.timer);
    run.wake?.();
    run.tracker = undefined;
    if (!this.disposed) this.set({ signIn: null, step: null });
  }

  // ── Local servers: only on a click ────────────────────────────────────

  async scan(): Promise<void> {
    if (this.s.scan.status === 'scanning') return;
    this.set({ scan: { status: 'scanning', servers: [], note: null } });
    let servers: LocalLlmServer[] = [];
    try {
      servers = await this.deps.scanServers();
    } catch (err) {
      this.set({
        scan: this.s.screen === 'connect-local'
          ? { status: 'done', servers: [], note: message(err) }
          : { status: 'idle', servers: [], note: null },
      });
      return;
    }
    if (this.s.screen !== 'connect-local') {
      // The person left while it ran: drop the result.
      this.set({ scan: { status: 'idle', servers: [], note: null } });
      return;
    }
    if (servers.length === 0) {
      this.set({
        scan: { status: 'done', servers: [], note: 'No local servers found. Enter an address below.' },
      });
      return;
    }
    this.set({ scan: { status: 'done', servers, note: null } });
    this.go('connect-local-found');
  }

  /** "Enter an address instead" on the found screen. */
  enterAddress(): void {
    this.unwindTo('connect-local');
  }

  // ── Skip, add another, open ───────────────────────────────────────────

  /** "Skip for now": setup still finishes; the agent is not started. */
  skip(): void {
    this.set({ skipped: true });
    this.pendingProvider = null;
    if (this.s.stack === 'ready') {
      this.history.length = 0;
      this.go('ready', 'forward', false);
      this.persist();
      return;
    }
    this.waitingFor = 'ready';
    this.go('starting');
    this.persist();
    if (this.s.stack === 'failed') this.go(this.s.blocker ? 'fix-engine' : 'fix-network');
  }

  /** "Add another provider" on the ready screen. */
  addAnother(): void {
    this.set({ providerId: null, formError: null, providerPhase: 'none' });
    this.go('provider');
  }

  /** "Open WorkFort". */
  async openWorkFort(): Promise<void> {
    if (this.s.open === 'opening') return;
    this.set({ open: 'opening', openError: null });
    if (!this.s.providerSaved) {
      // Skipped: finish setup and open WorkFort without the agent.
      await this.finish();
      this.deps.openFort();
      return;
    }
    try {
      await this.deps.completeOnboarding();
    } catch (err) {
      this.set({ open: 'failed', openError: message(err) });
      return;
    }
    await this.finish();
    this.set({ open: 'idle' });
  }

  /** "Create or import a project" on the finish screen: finishes the setup as "Open WorkFort" does, then goes there. */
  async newProject(): Promise<void> {
    if (this.s.open === 'opening') return;
    await this.openWorkFort();
    if (this.s.open !== 'failed') await this.deps.openNewProject();
  }

  /** "Open #general anyway" after the agent failed to start. */
  async openGeneralAnyway(): Promise<void> {
    await this.finish();
    this.deps.openGeneral();
  }

  private async finish(): Promise<void> {
    this.done = true;
    try {
      await this.deps.saveState(this.snapshot());
    } catch {
      // The wizard is finished either way; a failed write only shows it once more.
    }
  }

  // ── Back and proxy settings ───────────────────────────────────────────

  back(): void {
    if (!this.s.canGoBack) return;
    if (this.s.screen === 'proxy') return this.leaveProxy();
    if (this.program && ['sign-in', 'fix-network', 'fix-engine'].includes(this.s.screen)) this.endProgram();
    if (this.s.screen === 'fix-network' && this.providerUnreachable) {
      // Back to the key form: the key is typed there, no need to keep a copy.
      this.providerUnreachable = false;
      this.pendingProvider = null;
      this.set({ networkError: null });
    }
    let to = this.history.pop() ?? 'provider';
    while (to === this.s.screen && this.history.length > 0) to = this.history.pop() as Screen;
    this.set({ formError: null });
    this.go(to, 'backward', false);
  }

  async openProxy(): Promise<void> {
    if (this.s.screen === 'proxy') return;
    this.proxyReturn = this.s.screen;
    this.deferred = null;
    this.set({ proxyError: null });
    this.go('proxy');
    await this.loadNetwork();
  }

  /** Closes Proxy settings: to what finished meanwhile, a failure, or where it was opened. */
  private leaveProxy(): void {
    if (this.s.screen !== 'proxy') return;
    const deferred = this.deferred;
    this.deferred = null;
    if (this.s.stack === 'failed') {
      this.go(this.s.blocker ? 'fix-engine' : 'fix-network', 'backward', false);
    } else if (deferred) {
      if (deferred.direction === 'backward') this.unwindTo(deferred.screen);
      else this.go(deferred.screen, deferred.direction, deferred.push);
    } else {
      this.unwindTo(this.proxyReturn);
    }
  }

  /** The saved proxy settings as the page may see them: never the password. */
  private async loadNetwork(): Promise<void> {
    try {
      this.set({ network: await this.deps.getNetwork() });
    } catch (err) {
      this.set({ proxyError: message(err) });
    }
  }

  /**
   * Saves the proxy settings, then returns to where the person was and retries
   * what failed. Without a password the saved one stays.
   */
  async saveProxy(form: { address: string; user: string; password: string; caPem: string | null }): Promise<boolean> {
    if (this.s.proxyBusy) return false;
    const address = form.address.trim();
    const config: LocalNetworkConfig = {
      http_proxy: address || null,
      https_proxy: address || null,
      proxy_username: form.user.trim() || null,
      proxy_password: form.password || null,
      no_proxy: this.s.network?.no_proxy ?? null,
      extra_ca_pem: form.caPem ?? this.s.network?.extra_ca_pem ?? null,
    };
    const keep = !!this.s.network?.has_credentials && !config.proxy_username && !config.proxy_password;
    this.set({ proxyBusy: true, proxyError: null });
    try {
      const res = await this.deps.applyNetwork(config, keep);
      this.set({ network: res.config });
    } catch (err) {
      this.set({ proxyBusy: false, proxyError: message(err) });
      return false;
    }
    this.set({ proxyBusy: false });
    const failed = this.s.stack === 'failed';
    if (failed) {
      // Leave first so that the retry can open the progress screen.
      if (this.s.screen === 'proxy') this.unwindTo(this.proxyReturn);
      await this.retry();
    } else {
      this.leaveProxy();
    }
    return true;
  }

  /** "Try again" on `fix-network`: saves what was typed, then retries. */
  async saveAndRetry(form: { address: string; user: string; password: string; caPem: string | null }): Promise<boolean> {
    if (this.s.proxyBusy) return false;
    const address = form.address.trim();
    const touched = address || form.user.trim() || form.password || form.caPem;
    if (touched) {
      const ok = await this.applyOnly(form);
      if (!ok) return false;
    }
    await this.retry();
    return true;
  }

  private async applyOnly(form: { address: string; user: string; password: string; caPem: string | null }): Promise<boolean> {
    const address = form.address.trim();
    const net = this.s.network ?? (await this.deps.getNetwork().catch(() => null));
    const config: LocalNetworkConfig = {
      http_proxy: address || net?.http_proxy || null,
      https_proxy: address || net?.https_proxy || null,
      proxy_username: form.user.trim() || null,
      proxy_password: form.password || null,
      no_proxy: net?.no_proxy ?? null,
      extra_ca_pem: form.caPem ?? net?.extra_ca_pem ?? null,
    };
    const keep = !!net?.has_credentials && !config.proxy_username && !config.proxy_password;
    this.set({ proxyBusy: true, proxyError: null });
    try {
      const res = await this.deps.applyNetwork(config, keep);
      this.set({ network: res.config, proxyBusy: false });
      return true;
    } catch (err) {
      this.set({ proxyBusy: false, proxyError: message(err) });
      return false;
    }
  }

  // ── Saved state ───────────────────────────────────────────────────────

  private snapshot(): PersistedWizardState {
    const screen = this.s.screen;
    const step: PersistedWizardState['step'] =
      CHOICE_SCREENS.includes(screen) ? 'welcome' : screen === 'ready' ? 'ready' : 'provider';
    return {
      version: 1,
      started: this.started,
      providerSaved: this.s.providerSaved,
      skipped: this.s.skipped,
      done: this.done,
      step,
    };
  }

  private persist(): void {
    void this.deps.saveState(this.snapshot()).catch(() => {});
  }
}

const ADOPT = '\u0000adopt';

/** One subscription sign-in that is under way. */
interface ProgramRun {
  option: ProgramOption;
  /** The download failed: `fix-network`'s \"Try again\" repeats it. */
  downloadFailed: boolean;
  running: boolean;
  /** Reading the sign-in is over. */
  done: boolean;
  finishing?: boolean;
  /** ChatGPT: which try is the current one. */
  attempt?: number;
  polling?: boolean;
  account?: string;
  team?: string;
  tracker?: SignInTracker;
  /** What the sign-in looked like when the shown error was set (or `adopt`: the next answer). */
  errorKey?: string;
  /** The key of the last answer of Hive that was applied. */
  lastKey?: string;
  timer?: ReturnType<typeof setTimeout>;
  wake?: () => void;
}

function withoutKind(body: NewProvider): Partial<NewProvider> {
  const { name: _name, kind: _kind, ...rest } = body;
  return rest;
}

/** One clear thing to fix before anything starts, or null. */
export function preflightBlocker(report: LocalPreflightReport): Blocker | null {
  if (!report.engine) {
    return {
      title: 'WorkFort needs Docker or Podman',
      text:
        report.guidance ??
        'No Docker or Podman was found. Install one of them, start it, then try again.',
    };
  }
  if (!report.arch_supported) {
    return {
      title: 'This computer is not supported',
      text: 'Local WorkFort runs on 64-bit Intel, AMD and Arm computers (amd64 and arm64).',
    };
  }
  const free = report.resources?.disk_free_bytes;
  if (free != null && free < MIN_DISK_BYTES) {
    return {
      title: 'Not enough disk space',
      text: `Local WorkFort needs about 10 GB of free disk space and this computer has ${(free / 2 ** 30).toFixed(1)} GB. Free some space, then try again.`,
    };
  }
  if (report.port_error) {
    return {
      title: 'WorkFort cannot find free ports',
      text: `${report.port_error} Close the programs that use ports 16180 to 16189, then try again.`,
    };
  }
  return null;
}
