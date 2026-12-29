import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WizardController, type PersistedWizardState, type WizardDeps, type WizardState } from './controller';
import { HiveError, hiveApi, type HiveAccount, type HiveApi, type HiveModel, type SignInSnapshot, type TeamProfile } from './hive-signin';
import {
  ANTHROPIC_DEFAULT_MODEL,
  ANTIGRAVITY_DEFAULT_MODEL,
  ALL_ROWS,
  AUTH_KEEPER,
  GOOGLE_DEFAULT_MODEL,
  LOGIN_KEEPER,
  OPENAI_DEFAULT_MODEL,
  offersSignIn,
  rowsFor,
} from './providers';
import { checkAnswer, loginAnswerPayload, reasonText, safeLink, SIGN_IN_POLL_MS } from './program-sign-in';
import type { LocalStatus, LocalToolsRun, ProviderSignInResult } from '../mobile';
import stack from '../../../../../go/scope/internal/local/stack/local-stack.json';

const GIB = 2 ** 30;
const MIN = 60_000;
const START = new Date('2026-12-21T10:00:00Z');
const URL_SECRET = 'https://sign-in.example/auth?state=URL-SECRET-77';
const CODE_SECRET = 'USER-CODE-4242';
const ANSWER_SECRET = 'ANSWER-SECRET-9911';
const KEY = 'age1' + 'q'.repeat(58);

function keeperStatus(over: Partial<LocalStatus> = {}, keeper: Record<string, unknown> = {}): LocalStatus {
  return {
    initialized: true,
    port_base: 16180,
    pylon_url: null,
    services: [],
    keepers: ['login-keeper', 'auth-keeper'].map((name) => ({ name, enabled: true, has_key: true, state: 'running', ...keeper })),
    ...over,
  } as LocalStatus;
}

/** A login keeper that also serves Copilot. */
const copilotStatus = (keeper: Record<string, unknown> = {}) =>
  keeperStatus({
    keepers: [
      { name: 'auth-keeper', enabled: true, has_key: true, state: 'running' },
      { name: 'login-keeper', enabled: true, has_key: true, state: 'running', kinds: ['claude-acp', 'agy-acp', 'github-copilot'], ...keeper },
    ],
  });

function request(over: Record<string, unknown> = {}) {
  return {
    request_id: 'req-1',
    account_id: 'antigravity',
    host_id: 'host-1',
    public_key: KEY,
    expires_at: new Date(START.getTime() + 30 * MIN).toISOString(),
    url: URL_SECRET,
    user_code: CODE_SECRET,
    needs_input: true,
    ...over,
  };
}

function tools(over: Partial<LocalToolsRun> = {}, names = ['agy']): LocalToolsRun {
  return {
    exit_code: 0,
    outcome: {
      ok: true,
      interrupted: false,
      network_problem: false,
      tools: names.map((name) => ({ name, state: 'ok', ok: true })),
    },
    ...over,
  };
}

/** A fake Hive that keeps its answers in plain fields the tests change. */
function makeWorld(over: { accounts?: HiveAccount[]; keeper?: string; team?: string } = {}) {
  const w = {
    calls: [] as string[],
    settings: {
      default_login_keeper: over.keeper ?? 'login-keeper',
      default_keeper: 'auth-keeper',
      local_worker_team_id: over.team ?? 'team-1',
    } as Record<string, unknown>,
    accounts: over.accounts ?? ([] as HiveAccount[]),
    snap: { state: 'sign_in_required', connected: false } as SignInSnapshot,
    models: [] as HiveModel[],
    modelCalls: 0,
    profile: null as TeamProfile | null,
    saved: null as TeamProfile | null,
    startError: null as unknown,
    sealedError: null as unknown,
    profileError: null as unknown,
    sealed: [] as { request_id: string; sealed: string }[],
    sealInputs: [] as { publicKey: string; content: string }[],
  };
  const hive: HiveApi = {
    settings: async () => (w.calls.push('settings'), w.settings),
    listAccounts: async () => (w.calls.push('listAccounts'), w.accounts.map((a) => ({ ...a }))),
    createAccount: async (b) => {
      w.calls.push(`createAccount:${b.name}:${b.kind}:${b.keeper}`);
      w.accounts.push({ name: b.name, kind: b.kind, keeper: b.keeper });
    },
    getSignIn: async () => (w.calls.push('getSignIn'), JSON.parse(JSON.stringify(w.snap))),
    startSignIn: async (a) => {
      w.calls.push(`start:${a}`);
      if (w.startError) throw w.startError;
    },
    postSealed: async (_a, body) => {
      w.calls.push('sealed');
      if (w.sealedError) throw w.sealedError;
      w.sealed.push(body);
    },
    listModels: async () => (w.calls.push('models'), w.modelCalls++, w.models),
    getTeamProfile: async () => (w.calls.push('getProfile'), w.profile),
    putTeamProfile: async (_t, p) => {
      w.calls.push('putProfile');
      if (w.profileError) throw w.profileError;
      // Like Hive: only `account`, `model` and `settings`.
      const extra = Object.keys(p).filter((k) => !['account', 'model', 'settings'].includes(k));
      if (extra.length > 0) throw new HiveError(422, `unexpected property: ${extra.join(', ')}`);
      w.saved = p;
    },
  };
  return { w, hive };
}

function build(
  world: ReturnType<typeof makeWorld>,
  over: Partial<WizardDeps> & { status?: LocalStatus | (() => Promise<LocalStatus>) } = {},
) {
  const { w, hive } = world;
  const states: (PersistedWizardState | null)[] = [];
  const { status = keeperStatus(), ...rest } = over;
  const deps: WizardDeps = {
    preflight: async () => ({
      engine: { flavor: 'docker', arch: 'amd64', mem_total: 16 * GIB },
      engine_endpoint: 'unix:///var/run/docker.sock',
      arch_supported: true,
      resources: { mem_total_bytes: 16 * GIB, disk_free_bytes: 100 * GIB, concurrency_hint: 2, warnings: [] },
      port_block: { base: 16180, size: 10 },
      port_error: null,
      host_alias: null,
      initialized: false,
      guidance: null,
    }),
    init: async () => {},
    start: async () => keeperStatus(),
    signIn: async () => {},
    loadState: async () => null,
    saveState: async (s) => void states.push(s),
    scanServers: async () => [],
    getNetwork: async () => ({
      http_proxy: null,
      https_proxy: null,
      has_credentials: false,
      no_proxy: null,
      extra_ca_pem: null,
      extra_ca_count: 0,
    }),
    applyNetwork: async (config) => ({
      config: {
        http_proxy: config.http_proxy ?? null,
        https_proxy: config.https_proxy ?? null,
        has_credentials: false,
        no_proxy: null,
        extra_ca_pem: null,
        extra_ca_count: 0,
      },
      pushed: [],
    }),
    listProviders: async () => [],
    createProvider: async (p) => ({ id: 'prv', name: p.name }),
    updateProvider: async (id) => ({ id, name: 'x' }),
    testProvider: async () => ({ result: 'ok' }),
    completeOnboarding: async () => {},
    openFort: () => {},
    openGeneral: () => {},
    openNewProject: async () => {},
    openTeamFort: () => {},
    localStatus: typeof status === 'function' ? status : async () => status,
    downloadTools: async (kind) => (w.calls.push(`download:${kind}`), tools({}, { claude: ['claude', 'claude-agent-acp'], antigravity: ['agy'], github_copilot: ['copilot'] }[kind])),
    hive,
    signInChatGpt: async (a) => (w.calls.push(`chatgpt:${a}`), { status: 'delivered' }),
    cancelChatGpt: () => void w.calls.push('chatgpt-cancel'),
    seal: async (p) => {
      w.sealInputs.push(p);
      return 'SEALED-BASE64';
    },
    onBootProgress: async () => () => {},
    ...rest,
  };
  const c = new WizardController(deps);
  return { c, w, states };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function atConnect(id: 'openai' | 'antigravity' | 'claude', over: Parameters<typeof build>[1] = {}, world = makeWorld()) {
  const b = build(world, over);
  await b.c.init();
  b.c.startLocal();
  await flush();
  b.c.choose(id);
  b.c.connectWith('subscription');
  return { ...b, world };
}

/** Clicks "Download & Sign In" and runs to the sign-in screen. */
async function atSignIn(id: 'openai' | 'antigravity' | 'claude' = 'antigravity', over: Parameters<typeof build>[1] = {}, world = makeWorld()) {
  const b = await atConnect(id, over, world);
  b.c.downloadAndSignIn();
  await flush();
  return b;
}

/** The text of everything the page could show or keep, but the sign-in view. */
function leaks(c: WizardController, states: unknown[]): string {
  const { signIn: _signIn, ...rest } = c.state as WizardState;
  return JSON.stringify({ rest, states });
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the rows', () => {
  /** The rows whose subscription is offered. */
  const subs = (rows: { id: string; subscription?: unknown }[]) => rows.filter((r) => r.subscription).map((r) => r.id);
  const rowSubs = (s: LocalStatus | null | undefined) => subs(rowsFor(s));
  const all = ['openai', 'antigravity', 'claude'];

  it('one row per provider, in order, whatever the keepers are', () => {
    const labels = ['OpenAI', 'Antigravity', 'Claude', 'GitHub Copilot', 'Local or compatible model'];
    expect(ALL_ROWS.map((r) => r.label)).toEqual(labels);
    // Copilot has no API key: without its sign-in there is no row.
    expect(rowsFor(null).map((r) => r.label)).toEqual(labels.filter((l) => l !== 'GitHub Copilot'));
    expect(ALL_ROWS.filter((r) => r.tag).map((r) => r.id)).toEqual(['openai', 'antigravity']);
  });

  it('each subscription needs its own keeper', () => {
    const only = (name: string) => keeperStatus({ keepers: [{ name, enabled: true, has_key: true, state: 'running' }] });
    expect(rowSubs(only(LOGIN_KEEPER))).toEqual(['antigravity', 'claude']);
    expect(rowSubs(only(AUTH_KEEPER))).toEqual(['openai']);
    expect(rowSubs(only('other'))).toEqual([]);
    expect(offersSignIn(only(AUTH_KEEPER), LOGIN_KEEPER)).toBe(false);
  });

  it('no status: no subscription', () => expect(rowSubs(null)).toEqual([]));
  it('no entry for the keeper: none', () => expect(rowSubs(keeperStatus({ keepers: [] }))).toEqual([]));
  it('no keepers field at all: none', () => expect(rowSubs(keeperStatus({ keepers: undefined }))).toEqual([]));
  it('switched off: none', () => expect(rowSubs(keeperStatus({}, { enabled: false }))).toEqual([]));
  it('on without a key: none', () => expect(rowSubs(keeperStatus({}, { has_key: false }))).toEqual([]));
  it('on before setup: all', () =>
    expect(rowSubs(keeperStatus({ initialized: false }, { has_key: false }))).toEqual(all));
  it('on with the key: all', () => expect(rowSubs(keeperStatus())).toEqual(all));

  it('reads the status only after the click, and again once the stack is ready', async () => {
    const status = vi.fn(async () => keeperStatus({ keepers: [] }));
    const { c } = build(makeWorld(), { status });
    await c.init();
    await flush();
    expect(status).not.toHaveBeenCalled();
    status.mockResolvedValueOnce(keeperStatus({ keepers: [] }));
    status.mockResolvedValue(keeperStatus());
    c.startLocal();
    expect(subs(c.state.rows)).toEqual([]);
    await flush();
    expect(status.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(subs(c.state.rows)).toEqual(all);
  });

  it('an unreadable status leaves the subscriptions out', async () => {
    const { c } = build(makeWorld(), {
      status: async () => {
        throw new Error('no engine');
      },
    });
    await c.init();
    c.startLocal();
    await flush();
    expect(subs(c.state.rows)).toEqual([]);
  });

  it('without its keeper a provider goes straight to the key, and the subscription cannot be chosen', async () => {
    const { c } = build(makeWorld(), { status: keeperStatus({ keepers: [] }) });
    await c.init();
    c.startLocal();
    await flush();
    c.choose('antigravity');
    expect(c.state.screen).toBe('connect-key');
    c.connectWith('subscription');
    expect(c.state.screen).toBe('connect-key');
    c.back();
    expect(c.state.screen).toBe('provider');
  });

  it('Copilot shows only when its keeper lists the kind', () => {
    const ids = (s: LocalStatus | null) => rowsFor(s).map((r) => r.id);
    expect(ids(copilotStatus())).toEqual(['openai', 'antigravity', 'claude', 'copilot', 'local']);
    const without = ['openai', 'antigravity', 'claude', 'local'];
    // An app or a keeper that doesn't say, or that serves only the other two.
    expect(ids(keeperStatus())).toEqual(without);
    expect(ids(keeperStatus({}, { kinds: [] }))).toEqual(without);
    expect(ids(keeperStatus({}, { kinds: ['claude-acp', 'agy-acp'] }))).toEqual(without);
    expect(ids(copilotStatus({ enabled: false }))).toEqual(without);
    expect(ids(copilotStatus({ has_key: false }))).toEqual(without);
    expect(ids(null)).toEqual(without);
  });

  it('the kinds this release ships show every row, Copilot too', () => {
    const { kinds } = stack.keepers['login-keeper'];
    expect(kinds).toContain('github-copilot');
    expect(rowsFor(copilotStatus({ kinds })).map((r) => r.id)).toEqual(['openai', 'antigravity', 'claude', 'copilot', 'local']);
  });

  it('a listed kind is needed for the others too, once a keeper lists any', () => {
    const s = keeperStatus({
      keepers: [{ name: LOGIN_KEEPER, enabled: true, has_key: true, state: 'running', kinds: ['agy-acp'] }],
    });
    expect(rowSubs(s)).toEqual(['antigravity']);
  });

  it('nothing Hive returns offers Copilot', async () => {
    const world = makeWorld({ accounts: [{ name: 'copilot', kind: 'github-copilot', keeper: 'login-keeper' }] });
    world.w.settings = { default_login_keeper: 'login-keeper', local_worker_team_id: 'team-1', providers: ['github-copilot'] };
    const { c } = build(world);
    await c.init();
    c.startLocal();
    await flush();
    expect(c.state.rows.map((r) => r.id)).not.toContain('copilot');
    c.choose('copilot');
    expect(c.state.screen).toBe('provider');
  });
});

describe('GitHub Copilot', () => {
  const CODE = 'WDJB-MJHT';
  const deviceRequest = (over: Record<string, unknown> = {}) =>
    request({ account_id: 'copilot', url: 'https://github.com/login/device', user_code: CODE, needs_input: false, ...over });
  const pending = (over: Record<string, unknown> = {}): SignInSnapshot => ({
    state: 'sign_in_required',
    connected: false,
    start_requested_at: START.toISOString(),
    request: deviceRequest(over),
  });

  async function atCopilot(world = makeWorld()) {
    const b = build(world, { status: copilotStatus() });
    await b.c.init();
    b.c.startLocal();
    await flush();
    b.c.choose('copilot');
    return { ...b, world };
  }
  async function atCode(world = makeWorld()) {
    const b = await atCopilot(world);
    b.c.downloadAndSignIn();
    await flush();
    b.w.snap = pending();
    await wait(SIGN_IN_POLL_MS);
    return b;
  }

  it('opens its screen without asking how to connect, and downloads nothing yet; Back returns', async () => {
    const { c, w } = await atCopilot();
    expect(c.state.screen).toBe('connect-copilot');
    expect(w.calls).toEqual([]);
    c.back();
    expect(c.state.screen).toBe('provider');
  });

  it('downloads copilot, creates its account and starts the sign-in', async () => {
    const { c, w } = await atCopilot();
    c.downloadAndSignIn();
    await flush();
    expect(w.calls.slice(0, 6)).toEqual([
      'download:github_copilot',
      'settings',
      'listAccounts',
      'createAccount:copilot:github-copilot:login-keeper',
      'getSignIn',
      'start:copilot',
    ]);
    expect(c.state.screen).toBe('sign-in');
    expect(c.state.signIn).toMatchObject({ product: 'GitHub Copilot', preparing: true, waiting: false });
  });

  it('shows the link and the code, waits, and takes no answer', async () => {
    const { c, w } = await atCode();
    expect(c.state.signIn).toMatchObject({
      url: 'https://github.com/login/device',
      userCode: CODE,
      waiting: true,
      needsInput: false,
      checking: false,
      preparing: false,
    });
    await c.submitSignInAnswer('anything');
    expect(w.sealed).toEqual([]);
    // Still waiting as long as the request is open.
    await wait(10 * MIN);
    expect(c.state.signIn).toMatchObject({ waiting: true, userCode: CODE });
  });

  it('goes on by itself once the keeper has the token, with the first listed model', async () => {
    const { c, w, states } = await atCode();
    w.models = [{ id: 'hidden', hidden: true }, { id: 'copilot-listed-one' }, { id: 'copilot-listed-two' }];
    w.snap = { state: 'connected', connected: true };
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.screen).toBe('ready');
    expect(w.saved).toEqual({ account: 'copilot', model: 'copilot-listed-one' });
    expect(leaks(c, states)).not.toContain(CODE);
  });

  it('without a model list it says so and saves nothing; Try again needs no new sign-in', async () => {
    const { c, w } = await atCode();
    w.snap = { state: 'connected', connected: true };
    await wait(SIGN_IN_POLL_MS + MIN);
    expect(c.state.signIn?.finishError).toContain('models has not arrived yet');
    expect(w.saved).toBeNull();
    w.models = [{ id: 'late-model' }];
    await c.retryFinish();
    expect(c.state.screen).toBe('ready');
    expect(w.saved?.model).toBe('late-model');
    expect(w.calls.filter((x) => x.startsWith('start:'))).toEqual(['start:copilot']);
  });

  it('a refusal shows the reason, a code that ran out says so, and Try again gets a new code', async () => {
    const { c, w } = await atCode();
    w.snap = { state: 'failed', connected: false, reason: 'access was denied' };
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.signIn).toMatchObject({ failedReason: 'Access was denied', waiting: false, userCode: null });
    w.snap = { ...pending({ request_id: 'req-2', user_code: 'NEW1-CODE' }) };
    await c.signInTryAgain();
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.signIn).toMatchObject({ userCode: 'NEW1-CODE', waiting: true, failedReason: null });
    await wait(31 * MIN);
    expect(c.state.signIn).toMatchObject({ expired: true, waiting: false, userCode: null });
  });
});

describe('how to connect', () => {
  it.each([
    ['openai', 'connect-chatgpt', 'openai'],
    ['antigravity', 'connect-download', 'google'],
    ['claude', 'connect-claude', 'anthropic'],
  ])('%s asks first; Subscription opens %s, API key the key screen; Back returns', async (id, screen, key) => {
    const { c } = build(makeWorld());
    await c.init();
    c.startLocal();
    await flush();
    c.choose(id);
    expect(c.state.screen).toBe('connect-method');
    c.connectWith('subscription');
    expect(c.state.screen).toBe(screen);
    c.back();
    expect(c.state.screen).toBe('connect-method');
    c.connectWith('key');
    expect(c.state.screen).toBe('connect-key');
    expect(c.state.providerId).toBe(key);
    c.back();
    c.back();
    expect(c.state.screen).toBe('provider');
  });

  it('a local model skips the question', async () => {
    const { c } = build(makeWorld());
    await c.init();
    c.startLocal();
    await flush();
    c.choose('local');
    expect(c.state.screen).toBe('connect-local');
  });

  it('a Google key is saved with Google\'s address and model', async () => {
    const saved: unknown[] = [];
    const { c } = build(makeWorld(), { createProvider: async (p) => (saved.push(p), { id: 'prv', name: p.name }) });
    await c.init();
    c.startLocal();
    await flush();
    c.choose('antigravity');
    c.connectWith('key');
    c.submitKey('AIza-test');
    await flush();
    expect(saved).toEqual([
      {
        name: 'google',
        kind: 'openai_compatible',
        model: GOOGLE_DEFAULT_MODEL,
        base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
        secret: 'AIza-test',
      },
    ]);
    expect(c.state.screen).toBe('ready');
  });
});

describe('ChatGPT', () => {
  const open = { state: 'sign_in_required', connected: false, request: request({ url: null, user_code: null }) } as SignInSnapshot;
  const confirmed = { state: 'connected', connected: true } as SignInSnapshot;
  /** The app's side of the browser sign-in, answered by the test. */
  function browser(w: ReturnType<typeof makeWorld>['w']) {
    const answers: ((r: ProviderSignInResult) => void)[] = [];
    const signInChatGpt = (a: string) => {
      w.calls.push(`chatgpt:${a}`);
      return new Promise<ProviderSignInResult>((resolve) => answers.push(resolve));
    };
    return { answers, signInChatGpt };
  }

  it('downloads nothing, waits for the request, opens the browser once, and is ready when the keeper confirms', async () => {
    const world = makeWorld();
    const app = browser(world.w);
    world.w.models = [{ id: 'gpt-listed' }];
    const { c, w } = await atConnect('openai', { signInChatGpt: app.signInChatGpt }, world);
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('sign-in');
    expect(c.state.signIn?.preparing).toBe(true);
    expect(w.calls).toContain('createAccount:chatgpt:openai-chatgpt:auth-keeper');
    expect(w.calls.filter((x) => /^(download|start|chatgpt):/.test(x))).toEqual([]);
    w.snap = open;
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.signIn?.inBrowser).toBe(true);
    await wait(30_000);
    expect(w.calls.filter((x) => x === 'chatgpt:chatgpt')).toHaveLength(1);
    w.snap = { state: 'waiting_for_receiver', connected: false };
    app.answers[0]({ status: 'delivered' });
    await flush();
    expect(c.state.signIn?.checking).toBe(true);
    w.snap = confirmed;
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.screen).toBe('ready');
    expect(w.saved).toEqual({ account: 'chatgpt', model: 'gpt-listed' });
  });

  it('uses the default model when it is listed', async () => {
    const world = makeWorld();
    world.w.snap = confirmed;
    world.w.models = [{ id: 'gpt-other' }, { id: OPENAI_DEFAULT_MODEL }];
    const { c, w } = await atSignIn('openai', {}, world);
    expect(c.state.screen).toBe('ready');
    expect(w.saved).toEqual({ account: 'chatgpt', model: OPENAI_DEFAULT_MODEL });
    expect(w.calls).not.toContain('chatgpt:chatgpt');
  });

  it.each([
    [{ status: 'cancelled' } as ProviderSignInResult, 'The sign-in was cancelled.'],
    [{ status: 'failed', reason: 'Not this account.' } as ProviderSignInResult, 'Not this account.'],
  ])('%o shows the reason; Try again opens the browser again', async (result, text) => {
    const world = makeWorld();
    world.w.snap = open;
    const app = browser(world.w);
    const { c } = await atSignIn('openai', { signInChatGpt: app.signInChatGpt }, world);
    app.answers[0](result);
    await flush();
    expect(c.state.signIn?.failedReason).toBe(text);
    void c.signInTryAgain();
    await flush();
    expect(app.answers).toHaveLength(2);
    expect(c.state.signIn?.inBrowser).toBe(true);
  });

  it('opening the browser again ignores the end of the attempt before', async () => {
    const world = makeWorld();
    world.w.snap = open;
    const app = browser(world.w);
    const { c } = await atSignIn('openai', { signInChatGpt: app.signInChatGpt }, world);
    void c.signInTryAgain();
    await flush();
    app.answers[0]({ status: 'cancelled' });
    await flush();
    expect(c.state.signIn?.inBrowser).toBe(true);
    expect(c.state.signIn?.failedReason).toBeNull();
  });

  it('a refusal of the keeper after the delivery is shown', async () => {
    const world = makeWorld();
    world.w.snap = open;
    const app = browser(world.w);
    const { c, w } = await atSignIn('openai', { signInChatGpt: app.signInChatGpt }, world);
    w.snap = { state: 'failed', connected: false, reason: 'this plan has no access' };
    app.answers[0]({ status: 'delivered' });
    await flush();
    expect(c.state.signIn?.failedReason).toBe('This plan has no access');
  });

  it('no request after a minute: slow, and it still goes on when one comes', async () => {
    const { c, w } = await atSignIn('openai');
    await wait(MIN + 5000);
    expect(c.state.signIn?.slow).toBe(true);
    w.snap = open;
    await wait(SIGN_IN_POLL_MS);
    expect(w.calls).toContain('chatgpt:chatgpt');
  });

  it('Back cancels the browser sign-in and returns to the connect screen', async () => {
    const world = makeWorld();
    world.w.snap = open;
    const app = browser(world.w);
    const { c, w } = await atSignIn('openai', { signInChatGpt: app.signInChatGpt }, world);
    c.back();
    expect(w.calls).toContain('chatgpt-cancel');
    expect(c.state.screen).toBe('connect-chatgpt');
    app.answers[0]({ status: 'cancelled' });
    await wait(10_000);
    expect(c.state.screen).toBe('connect-chatgpt');
    expect(c.state.signIn).toBeNull();
  });

  it('without a ChatGPT keeper in the settings it returns to the connect screen', async () => {
    const world = makeWorld();
    world.w.settings.default_keeper = '';
    const { c } = await atSignIn('openai', {}, world);
    expect(c.state.screen).toBe('connect-chatgpt');
    expect(c.state.formError).toContain('not ready');
  });
});

describe('the connect screens', () => {
  it('Antigravity and Claude open their screens and download nothing yet', async () => {
    const { c, w } = await atConnect('antigravity');
    expect(c.state.screen).toBe('connect-download');
    c.back();
    c.back();
    c.choose('claude');
    c.connectWith('subscription');
    expect(c.state.screen).toBe('connect-claude');
    await wait(10_000);
    expect(w.calls).toEqual([]);
  });
});

describe('after the click', () => {
  it('waits for the stack, then downloads, reads the settings, finds the account and starts', async () => {
    const world = makeWorld();
    const pre = { release: () => {} };
    const gate = new Promise<void>((r) => (pre.release = r));
    const { c, w } = await atConnect('antigravity', { signIn: () => gate }, world);
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('starting');
    expect(c.state.step).toBe('Waiting for WorkFort to get ready');
    expect(w.calls).toEqual([]);
    pre.release();
    await flush();
    expect(c.state.screen).toBe('sign-in');
    expect(w.calls.slice(0, 6)).toEqual([
      'download:antigravity',
      'settings',
      'listAccounts',
      'createAccount:antigravity:agy-acp:login-keeper',
      'getSignIn',
      'start:antigravity',
    ]);
  });

  it('shows a text for each step', async () => {
    const steps: (string | null)[] = [];
    const world = makeWorld();
    const b = await atConnect('antigravity', {}, world);
    b.c.subscribe((s) => {
      if (steps.at(-1) !== s.step) steps.push(s.step);
    });
    b.c.downloadAndSignIn();
    await flush();
    expect(steps).toEqual([
      'Waiting for WorkFort to get ready',
      'Downloading Antigravity',
      'Reading the sign-in settings',
      'Setting up the Antigravity account',
      null,
    ]);
  });

  it('a failed tool opens fix-network although the call succeeded; Try again repeats the download', async () => {
    let fail = true;
    const world = makeWorld();
    const { c, w } = await atConnect(
      'claude',
      {
        downloadTools: async (kind) => {
          w.calls.push(`download:${kind}`);
          return tools(
            {},
            ['claude', 'claude-agent-acp'],
          ).outcome && fail
            ? {
                exit_code: 0,
                outcome: {
                  ok: true,
                  interrupted: false,
                  network_problem: true,
                  tools: [
                    { name: 'claude', state: 'ok', ok: true },
                    { name: 'claude-agent-acp', state: 'failed', ok: false, recovery: 'Check the proxy settings.' },
                  ],
                },
              }
            : tools({}, ['claude', 'claude-agent-acp']);
        },
      },
      world,
    );
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('fix-network');
    expect(c.state.networkError).toContain('claude-agent-acp');
    expect(w.calls).toEqual(['download:claude']);
    fail = false;
    await c.retry();
    await flush();
    expect(w.calls.filter((x) => x === 'download:claude')).toHaveLength(2);
    expect(c.state.screen).toBe('sign-in');
  });

  it('a download that throws also opens fix-network', async () => {
    const { c } = await atConnect('antigravity', {
      downloadTools: async () => {
        throw new Error('x509: certificate signed by unknown authority');
      },
    });
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('fix-network');
  });

  it('a missing tool in the report counts as failed', async () => {
    const { c } = await atConnect('antigravity', { downloadTools: async () => tools({}, []) });
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('fix-network');
  });

  it('Back from fix-network drops the connection and returns to the connect screen', async () => {
    const world = makeWorld();
    const { c, w } = await atConnect('antigravity', { downloadTools: async () => tools({ exit_code: 1 }) }, world);
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('fix-network');
    c.back();
    expect(c.state.screen).toBe('connect-download');
    await wait(5000);
    expect(w.calls).toEqual([]);
  });

  it.each([
    ['no login keeper', { default_login_keeper: '', local_worker_team_id: 'team-1' }],
    ['no worker team', { default_login_keeper: 'login-keeper', local_worker_team_id: '' }],
    ['nothing', {}],
  ])('returns to the connect screen with a message when settings have %s', async (_n, settings) => {
    const world = makeWorld();
    world.w.settings = settings;
    const { c, w } = await atConnect('antigravity', {}, world);
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('connect-download');
    expect(c.state.formError).toMatch(/not ready/i);
    expect(w.calls).not.toContain('listAccounts');
  });

  it('a Hive error on the settings returns to the connect screen with Hive\'s reason', async () => {
    const world = makeWorld();
    world.hive.settings = async () => {
      throw new HiveError(500, 'Hive is down');
    };
    const { c } = await atConnect('antigravity', {}, world);
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('connect-download');
    expect(c.state.formError).toBe('Hive is down');
  });

  it('reuses an account of that kind with that keeper, and creates nothing', async () => {
    const world = makeWorld({
      accounts: [
        { name: 'mine', kind: 'agy-acp', keeper: 'login-keeper' },
        { name: 'antigravity', kind: 'agy-acp', keeper: 'someone-else' },
      ],
    });
    const { w } = await atSignIn('antigravity', {}, world);
    expect(w.calls.some((x) => x.startsWith('createAccount'))).toBe(false);
    expect(w.calls).toContain('start:mine');
  });

  it('a taken name gets a number, and the other account keeps its keeper', async () => {
    const world = makeWorld({
      accounts: [
        { name: 'antigravity', kind: 'agy-acp', keeper: 'someone-else' },
        { name: 'antigravity-2', kind: 'openai-compatible', keeper: null },
      ],
    });
    const { w } = await atSignIn('antigravity', {}, world);
    expect(w.calls).toContain('createAccount:antigravity-3:agy-acp:login-keeper');
    expect(w.accounts.find((a) => a.name === 'antigravity')?.keeper).toBe('someone-else');
  });

  it('Claude uses claude-acp and the name claude', async () => {
    const { w } = await atSignIn('claude');
    expect(w.calls).toContain('download:claude');
    expect(w.calls).toContain('createAccount:claude:claude-acp:login-keeper');
  });

  it('creates the account without a credential_ref', async () => {
    const world = makeWorld();
    const bodies: unknown[] = [];
    const create = world.hive.createAccount;
    world.hive.createAccount = async (b) => (bodies.push(b), create(b));
    await atSignIn('antigravity', {}, world);
    expect(bodies).toEqual([{ name: 'antigravity', kind: 'agy-acp', keeper: 'login-keeper' }]);
  });

  it('an account that is already connected goes straight to the model and ready', async () => {
    const world = makeWorld({ accounts: [{ name: 'antigravity', kind: 'agy-acp', keeper: 'login-keeper' }] });
    world.w.snap = { state: 'connected', connected: true };
    const { c, w } = await atSignIn('antigravity', {}, world);
    expect(w.calls.some((x) => x.startsWith('start:'))).toBe(false);
    expect(c.state.screen).toBe('ready');
    expect(c.state.providerSaved).toBe(true);
    expect(w.saved).toEqual({ account: 'antigravity', model: ANTIGRAVITY_DEFAULT_MODEL });
  });
});

describe('the sign-in screen', () => {
  const view = (c: WizardController) => c.state.signIn!;

  it('no link yet: preparing; after a minute the service isn\'t answering, and a late link shows', async () => {
    const { c, w } = await atSignIn();
    expect(c.state.screen).toBe('sign-in');
    expect(view(c)).toMatchObject({ preparing: true, slow: false, url: null });
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString() };
    await wait(MIN - 5000);
    expect(view(c).slow).toBe(false);
    await wait(10_000);
    expect(view(c)).toMatchObject({ preparing: true, slow: true });
    w.snap = { ...w.snap, request: request({ needs_input: false, user_code: null }) };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ preparing: false, slow: false, url: URL_SECRET });
  });

  it('reads every 3 seconds while open and stops when the screen closes', async () => {
    const { c, w } = await atSignIn();
    const reads = () => w.calls.filter((x) => x === 'getSignIn').length;
    const before = reads();
    await wait(SIGN_IN_POLL_MS * 4 + 100);
    expect(reads() - before).toBeGreaterThanOrEqual(4);
    expect(reads() - before).toBeLessThanOrEqual(5);
    c.back();
    expect(c.state.screen).toBe('connect-download');
    const after = reads();
    await wait(30_000);
    expect(reads()).toBe(after);
  });

  it('a link shows as an https link with the code and a field; only https is shown', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ url: URL_SECRET, userCode: CODE_SECRET, needsInput: true, checking: false });
    w.snap = { ...w.snap, request: request({ request_id: 'req-2', url: 'http://plain.example/x' }) };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).url).toBeNull();
    expect(view(c).unsafeLink).toBe(true);
    w.snap = { ...w.snap, request: request({ request_id: 'req-3', url: 'javascript:alert(1)' }) };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).url).toBeNull();
    expect(safeLink('https://ok.example/a')).toBe('https://ok.example/a');
    expect(safeLink('ftp://x')).toBeNull();
    expect(safeLink('nonsense')).toBeNull();
  });

  it('shows a code only when there is one, and the field only when input is needed', async () => {
    const { c, w } = await atSignIn();
    w.snap = {
      state: 'sign_in_required',
      connected: false,
      start_requested_at: START.toISOString(),
      request: request({ user_code: undefined, needs_input: false }),
    };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ url: URL_SECRET, userCode: null, needsInput: false });
  });

  it('sends the sealed answer, then says it is checking, with no second answer', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    await c.submitSignInAnswer(`  ${ANSWER_SECRET}  `);
    expect(w.sealed).toEqual([{ request_id: 'req-1', sealed: 'SEALED-BASE64' }]);
    expect(view(c)).toMatchObject({ checking: true, needsInput: false, busy: false });
    await c.submitSignInAnswer('again');
    expect(w.sealed).toHaveLength(1);
    await wait(2 * MIN + 30_000);
    expect(view(c)).toMatchObject({ checking: true, checkingSlow: false });
    await wait(40_000);
    expect(view(c)).toMatchObject({ checking: true, checkingSlow: true });
  });

  it('encrypts exactly this text to the request\'s key', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    await c.submitSignInAnswer(`  ${ANSWER_SECRET}\t`);
    expect(w.sealInputs).toHaveLength(1);
    expect(w.sealInputs[0].publicKey).toBe(KEY);
    expect(w.sealInputs[0].content).toBe(
      `{"version":1,"kind":"login-answer","request_id":"req-1","account_id":"antigravity","host_id":"host-1","answer":"${ANSWER_SECRET}"}`,
    );
    expect(loginAnswerPayload(request() as never, 'x')).toBe(
      '{"version":1,"kind":"login-answer","request_id":"req-1","account_id":"antigravity","host_id":"host-1","answer":"x"}',
    );
  });

  it('refuses an empty answer and a line break, without sending', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    await c.submitSignInAnswer('   ');
    expect(view(c).error).toBe('Enter the code first.');
    await c.submitSignInAnswer('abc\ndef');
    expect(view(c).error).toMatch(/one line/);
    expect(w.sealInputs).toEqual([]);
    expect(checkAnswer(' ok ')).toEqual({ answer: 'ok' });
  });

  it('failed: Hive\'s reason with a capital, or ours; Try again starts a new sign-in', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'failed', connected: false, reason: 'the code was wrong', updated_at: 'u1' };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ failedReason: 'The code was wrong', stillWorks: false });
    w.snap = { state: 'failed', connected: false, reason: '', updated_at: 'u2' };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).failedReason).toBe('The sign-in did not work.');
    expect(reasonText('  oops')).toBe('Oops');
    const starts = w.calls.filter((x) => x.startsWith('start:')).length;
    await c.signInTryAgain();
    expect(w.calls.filter((x) => x.startsWith('start:'))).toHaveLength(starts + 1);
    // The old failure is not about the new attempt. Hive sets `updated_at` on
    // every start and keeps the old failure until the attempt ends.
    w.snap = { state: 'failed', connected: false, reason: '', updated_at: 'u3', start_requested_at: START.toISOString() };
    await wait(SIGN_IN_POLL_MS * 2);
    expect(view(c)).toMatchObject({ failedReason: null, preparing: true });
    w.snap = { ...w.snap, updated_at: 'u4' };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ failedReason: null, preparing: true });
    // The attempt ended: neither a start nor a request is open.
    w.snap = { state: 'failed', connected: false, reason: 'no luck', updated_at: 'u5' };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).failedReason).toBe('No luck');
  });

  it('connected together with failed also says the current sign-in still works, and can continue with it', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'failed', connected: true, reason: 'renewal failed', updated_at: 'u1' };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ failedReason: 'Renewal failed', stillWorks: true });
    await c.continueWithCurrentSignIn();
    expect(c.state.screen).toBe('ready');
    expect(w.saved).toMatchObject({ account: 'antigravity' });
  });

  it('a start that ran out (5 minutes) says so, and Hive no longer lists it', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString() };
    await wait(5 * MIN - 5000);
    expect(view(c).expired).toBe(false);
    w.snap = { state: 'sign_in_required', connected: false };
    await wait(10_000);
    expect(view(c)).toMatchObject({ expired: true, preparing: false });
    await c.signInTryAgain();
    expect(view(c)).toMatchObject({ expired: false, preparing: true });
  });

  it('connected with no start or request open goes on, however late it is noticed', async () => {
    const world = makeWorld({ accounts: [{ name: 'antigravity', kind: 'agy-acp', keeper: 'login-keeper' }] });
    world.w.snap = { state: 'sign_in_required', connected: true };
    const { c, w } = await atSignIn('antigravity', {}, world);
    w.snap = { state: 'connected', connected: true, start_requested_at: START.toISOString() };
    await wait(5 * MIN + 1000);
    // Still a start that ran out, with the start open.
    expect(c.state.screen).toBe('sign-in');
    w.snap = { state: 'connected', connected: true };
    await wait(10_000);
    expect(c.state.screen).toBe('ready');
  });

  it('a request that ran out just after the code was sent still ends in ready when connected', async () => {
    const { c, w } = await atSignIn();
    const soon = new Date(START.getTime() + MIN).toISOString();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request({ expires_at: soon }) };
    await wait(SIGN_IN_POLL_MS);
    await c.submitSignInAnswer(ANSWER_SECRET);
    await wait(MIN + 5000);
    w.snap = { state: 'connected', connected: true };
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.screen).toBe('ready');
  });

  it('while the code is checked, the link, the user code and the field are hidden; later the text changes', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ url: URL_SECRET, userCode: CODE_SECRET });
    await c.submitSignInAnswer(ANSWER_SECRET);
    expect(view(c)).toMatchObject({ checking: true, url: null, userCode: null, unsafeLink: false });
    await wait(3 * MIN + 10_000);
    expect(view(c)).toMatchObject({ checking: true, checkingSlow: true, url: null, userCode: null });
  });

  it('an old error goes when the sign-in changes; after a 409 it stays for the state it explains', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    w.sealedError = new HiveError(409, 'conflict');
    w.snap = { ...w.snap, request: request({ request_id: 'req-2' }) };
    await c.submitSignInAnswer(ANSWER_SECRET);
    expect(view(c).error).toMatch(/changed or run out/);
    await wait(SIGN_IN_POLL_MS);
    // The first answer after the 409 is the state the error explains.
    expect(view(c).error).toMatch(/changed or run out/);
    expect(view(c).url).toBe(URL_SECRET);
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).error).toMatch(/changed or run out/);
    // A new link: the error is gone.
    w.snap = { ...w.snap, request: request({ request_id: 'req-3' }) };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).error).toBeNull();
    // A 403 is cleared when the state changes too.
    w.sealedError = new HiveError(403, 'forbidden');
    await c.submitSignInAnswer(ANSWER_SECRET);
    expect(view(c).error).toMatch(/permission/i);
    w.snap = { state: 'failed', connected: false, reason: 'no', updated_at: 'x' };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).error).toBeNull();
  });

  it('a request that ran out (expires_at) says so, also after Hive drops it', async () => {
    const { c, w } = await atSignIn();
    const soon = new Date(START.getTime() + MIN).toISOString();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request({ expires_at: soon }) };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).url).toBe(URL_SECRET);
    await wait(MIN);
    expect(view(c)).toMatchObject({ expired: true, url: null, needsInput: false });
    w.snap = { state: 'sign_in_required', connected: false };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ expired: true, url: null });
  });

  it('a different request id drops the old link and what was typed, and says the link is new', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    const epoch = view(c).answerEpoch;
    expect(view(c).newLink).toBe(false);
    w.snap = { ...w.snap, request: request({ request_id: 'req-2', url: 'https://sign-in.example/new', user_code: 'NEW-1' }) };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ url: 'https://sign-in.example/new', userCode: 'NEW-1', newLink: true });
    expect(view(c).answerEpoch).toBeGreaterThan(epoch);
  });

  it('a new link after the code was sent allows a new answer', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    await c.submitSignInAnswer(ANSWER_SECRET);
    expect(view(c).checking).toBe(true);
    w.snap = { ...w.snap, request: request({ request_id: 'req-2' }) };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c)).toMatchObject({ checking: false, needsInput: true });
  });

  it('connected with no start or request open goes on to the model, then ready', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'connected', connected: true, updated_at: 'u9' };
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.screen).toBe('ready');
    expect(c.state.providerSaved).toBe(true);
    expect(w.saved).toEqual({ account: 'antigravity', model: ANTIGRAVITY_DEFAULT_MODEL });
    const reads = w.calls.filter((x) => x === 'getSignIn').length;
    await wait(30_000);
    expect(w.calls.filter((x) => x === 'getSignIn').length).toBe(reads);
  });

  it('connected while a start is still pending keeps waiting', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'connected', connected: true, start_requested_at: START.toISOString() };
    await wait(SIGN_IN_POLL_MS * 2);
    expect(c.state.screen).toBe('sign-in');
    expect(view(c).preparing).toBe(true);
  });

  it('Back leaves the screen, drops the link; choosing the provider again starts over', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    expect(view(c).url).toBe(URL_SECRET);
    c.back();
    expect(c.state.screen).toBe('connect-download');
    expect(c.state.signIn).toBeNull();
    c.back();
    c.back();
    c.choose('antigravity');
    c.connectWith('subscription');
    c.downloadAndSignIn();
    await flush();
    expect(c.state.screen).toBe('sign-in');
    expect(w.calls.filter((x) => x === 'start:antigravity')).toHaveLength(2);
    expect(w.calls.filter((x) => x.startsWith('createAccount'))).toHaveLength(1);
  });

  it('a 409 on start reads the state again and explains', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'failed', connected: false, reason: 'no', updated_at: 'u1' };
    await wait(SIGN_IN_POLL_MS);
    w.startError = new HiveError(409, 'conflict');
    const reads = w.calls.filter((x) => x === 'getSignIn').length;
    await c.signInTryAgain();
    expect(view(c).error).toMatch(/changed/);
    expect(view(c).busy).toBe(false);
    await flush();
    expect(w.calls.filter((x) => x === 'getSignIn').length).toBeGreaterThan(reads);
  });

  it('a 403 says the permission is missing', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'failed', connected: false, reason: 'no', updated_at: 'u1' };
    await wait(SIGN_IN_POLL_MS);
    w.startError = new HiveError(403, 'forbidden');
    await c.signInTryAgain();
    expect(view(c).error).toMatch(/permission/i);
  });

  it('a 409 on the sealed answer reads the state again and explains; a 403 says the permission is missing', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    w.sealedError = new HiveError(409, `conflict about ${ANSWER_SECRET}`);
    await c.submitSignInAnswer(ANSWER_SECRET);
    expect(view(c).error).toMatch(/changed or run out/);
    expect(view(c).checking).toBe(false);
    expect(JSON.stringify(view(c).error)).not.toContain(ANSWER_SECRET);
    w.sealedError = new HiveError(403, 'forbidden');
    await c.submitSignInAnswer(ANSWER_SECRET);
    expect(view(c).error).toMatch(/permission/i);
  });

  it('a Hive error that echoes the answer never shows it', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    w.sealedError = new HiveError(500, `bad ${ANSWER_SECRET} at ${URL_SECRET} with ${CODE_SECRET}`);
    await c.submitSignInAnswer(ANSWER_SECRET);
    const text = view(c).error!;
    expect(text).not.toContain(ANSWER_SECRET);
    expect(text).not.toContain(URL_SECRET);
    expect(text).not.toContain(CODE_SECRET);
  });

  it('a failing seal shows no secret', async () => {
    const { c, w } = await atSignIn('antigravity', {
      seal: async () => {
        throw new Error('Could not seal the content');
      },
    });
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    await c.submitSignInAnswer(ANSWER_SECRET);
    expect(view(c).error).toBe('Could not seal the content');
    expect(w.sealed).toEqual([]);
  });
});

describe('secrets stay out of the page state', () => {
  it('link, code and answer are never in the state, the saved state or an error', async () => {
    const { c, w, states } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.signIn?.url).toBe(URL_SECRET);
    w.sealedError = new HiveError(409, 'conflict');
    await c.submitSignInAnswer(ANSWER_SECRET);
    for (const secret of [URL_SECRET, CODE_SECRET, ANSWER_SECRET, 'URL-SECRET-77']) {
      expect(leaks(c, states)).not.toContain(secret);
      expect(JSON.stringify(c.state.signIn)).not.toContain(ANSWER_SECRET);
    }
    w.sealedError = null;
    await c.submitSignInAnswer(ANSWER_SECRET);
    w.snap = { state: 'connected', connected: true };
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.screen).toBe('ready');
    expect(c.state.signIn).toBeNull();
    for (const secret of [URL_SECRET, CODE_SECRET, ANSWER_SECRET]) {
      expect(JSON.stringify(c.state)).not.toContain(secret);
      expect(JSON.stringify(states)).not.toContain(secret);
    }
  });

  it('leaving the screen drops the link from the state', async () => {
    const { c, w } = await atSignIn();
    w.snap = { state: 'sign_in_required', connected: false, start_requested_at: START.toISOString(), request: request() };
    await wait(SIGN_IN_POLL_MS);
    c.back();
    expect(JSON.stringify(c.state)).not.toContain(URL_SECRET);
    expect(JSON.stringify(c.state)).not.toContain(CODE_SECRET);
  });
});

describe('the model, then ready', () => {
  const connected = () => {
    const world = makeWorld({ accounts: [{ name: 'claude', kind: 'claude-acp', keeper: 'login-keeper' }] });
    world.w.snap = { state: 'connected', connected: true };
    return world;
  };

  it('Claude: uses ANTHROPIC_DEFAULT_MODEL when it is listed', async () => {
    const world = connected();
    world.w.models = [{ id: 'other-model' }, { id: ANTHROPIC_DEFAULT_MODEL }];
    const { c, w } = await atSignIn('claude', {}, world);
    expect(w.saved).toEqual({ account: 'claude', model: ANTHROPIC_DEFAULT_MODEL });
    expect(c.state.screen).toBe('ready');
  });

  it('Claude: otherwise the first listed model, skipping unavailable and hidden ones', async () => {
    const world = connected();
    world.w.models = [
      { id: 'gone', unavailable_since: '2026-12-01T00:00:00Z' },
      { id: 'secret', hidden: true },
      { id: 'first-ok' },
      { id: 'second-ok' },
    ];
    const { w } = await atSignIn('claude', {}, world);
    expect(w.saved).toEqual({ account: 'claude', model: 'first-ok' });
  });

  it('Claude: a hidden default is not used', async () => {
    const world = connected();
    world.w.models = [{ id: ANTHROPIC_DEFAULT_MODEL, hidden: true }, { id: 'x1' }];
    const { w } = await atSignIn('claude', {}, world);
    expect(w.saved?.model).toBe('x1');
  });

  it('Claude: waits every 3 seconds for up to a minute, then uses the default', async () => {
    const world = connected();
    const { c, w } = await atSignIn('claude', {}, world);
    expect(c.state.screen).not.toBe('ready');
    await wait(MIN - SIGN_IN_POLL_MS);
    expect(w.modelCalls).toBeGreaterThanOrEqual(19);
    expect(w.modelCalls).toBeLessThanOrEqual(21);
    await wait(SIGN_IN_POLL_MS + 1000);
    expect(c.state.screen).toBe('ready');
    expect(w.saved).toEqual({ account: 'claude', model: ANTHROPIC_DEFAULT_MODEL });
  });

  it('Claude: a list that arrives late is used', async () => {
    const world = connected();
    const { c, w } = await atSignIn('claude', {}, world);
    await wait(10_000);
    w.models = [{ id: 'late-model' }];
    await wait(SIGN_IN_POLL_MS + 100);
    expect(c.state.screen).toBe('ready');
    expect(w.saved?.model).toBe('late-model');
  });

  it('Antigravity: does not wait for models and uses the constant', async () => {
    const world = makeWorld({ accounts: [{ name: 'antigravity', kind: 'agy-acp', keeper: 'login-keeper' }] });
    world.w.snap = { state: 'connected', connected: true };
    world.w.models = [{ id: 'ignored' }];
    const { c, w } = await atSignIn('antigravity', {}, world);
    expect(w.modelCalls).toBe(0);
    expect(w.saved?.model).toBe(ANTIGRAVITY_DEFAULT_MODEL);
    expect(c.state.screen).toBe('ready');
  });

  it('sends only account, model and the settings of an existing default', async () => {
    const world = connected();
    world.w.profile = {
      account: 'antigravity',
      model: ANTIGRAVITY_DEFAULT_MODEL,
      settings: { temperature: 0.2 },
      routing: ['a'],
      preset: 'p',
      updated_by: 'someone',
      updated_at: 'then',
    };
    const { w } = await atSignIn('antigravity', {}, world);
    expect(w.saved).toEqual({ account: 'antigravity', model: ANTIGRAVITY_DEFAULT_MODEL, settings: { temperature: 0.2 } });
  });

  it('leaves out the settings of the old model when the account or model changes', async () => {
    const world = connected();
    world.w.profile = { account: 'old', model: 'old-model', settings: { temperature: 0.2 }, routing: ['a'] };
    const { w } = await atSignIn('antigravity', {}, world);
    expect(w.saved).toEqual({ account: 'antigravity', model: ANTIGRAVITY_DEFAULT_MODEL });
  });

  it('reads the default from the `profile` of Hive\'s answer, also when there is none', async () => {
    const answers: unknown[] = [
      { team_id: 't', profile: { account: 'a', model: 'm' } },
      { team_id: 't' },
    ];
    const orig = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(answers.shift()), { status: 200 })) as typeof fetch;
    try {
      expect(await hiveApi.getTeamProfile('t')).toEqual({ account: 'a', model: 'm' });
      expect(await hiveApi.getTeamProfile('t')).toBeNull();
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('a failed save shows the reason and Try again, with no new sign-in', async () => {
    const world = connected();
    world.w.models = [{ id: ANTHROPIC_DEFAULT_MODEL }];
    world.w.profileError = new HiveError(500, 'Hive could not save');
    const { c, w } = await atSignIn('claude', {}, world);
    expect(c.state.screen).toBe('sign-in');
    expect(c.state.signIn?.finishError).toBe('Hive could not save');
    world.w.profileError = null;
    await c.retryFinish();
    expect(c.state.screen).toBe('ready');
    expect(w.saved?.model).toBe(ANTHROPIC_DEFAULT_MODEL);
    expect(w.calls.filter((x) => x.startsWith('start:'))).toEqual([]);
  });

  it('after a real sign-in, a failed model step also offers Try again without a new sign-in', async () => {
    const { c, w } = await atSignIn();
    w.profileError = new HiveError(403, 'forbidden');
    w.snap = { state: 'connected', connected: true };
    await wait(SIGN_IN_POLL_MS);
    expect(c.state.screen).toBe('sign-in');
    expect(c.state.signIn?.finishError).toMatch(/permission/i);
    const starts = w.calls.filter((x) => x.startsWith('start:')).length;
    w.profileError = null;
    await c.retryFinish();
    expect(c.state.screen).toBe('ready');
    expect(w.calls.filter((x) => x.startsWith('start:'))).toHaveLength(starts);
  });

  it('ready has providerSaved set and is saved as ready', async () => {
    const world = connected();
    world.w.models = [{ id: ANTHROPIC_DEFAULT_MODEL }];
    const { c, states } = await atSignIn('claude', {}, world);
    expect(c.state.providerSaved).toBe(true);
    expect(states.at(-1)).toMatchObject({ providerSaved: true, step: 'ready' });
  });
});
