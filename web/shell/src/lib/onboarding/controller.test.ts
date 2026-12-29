import { describe, expect, it, vi } from 'vitest';
import {
  WizardController,
  looksLikeNetworkFailure,
  normalizeBaseUrl,
  preflightBlocker,
  type PersistedWizardState,
  type WizardDeps,
} from './controller';
import type { LocalLlmServer, LocalPreflightReport } from '../mobile';

const GIB = 2 ** 30;
const SECRET = 'sk-test-SECRET-key-123';

function report(over: Partial<LocalPreflightReport> = {}): LocalPreflightReport {
  return {
    engine: { flavor: 'docker', arch: 'amd64', mem_total: 16 * GIB },
    engine_endpoint: 'unix:///var/run/docker.sock',
    arch_supported: true,
    resources: { mem_total_bytes: 16 * GIB, disk_free_bytes: 100 * GIB, concurrency_hint: 2, warnings: [] },
    port_block: { base: 16180, size: 10 },
    port_error: null,
    host_alias: 'host.docker.internal',
    initialized: false,
    guidance: null,
    ...over,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A deps fake that records the order of calls. Every step answers at once unless a test holds it. */
function fakes(over: Partial<WizardDeps> = {}) {
  const calls: string[] = [];
  const saved: (PersistedWizardState | null)[] = [];
  const providers: { id: string; name: string; body: Record<string, unknown> }[] = [];
  const deps: WizardDeps = {
    preflight: async () => (calls.push('preflight'), report()),
    init: async () => void calls.push('init'),
    start: async () => (calls.push('start'), { initialized: true, port_base: 16180, pylon_url: null, services: [] }),
    signIn: async () => void calls.push('signIn'),
    loadState: async () => null,
    saveState: async (s) => void saved.push(s),
    scanServers: async () => (calls.push('scan'), []),
    getNetwork: async () => ({
      http_proxy: null,
      https_proxy: null,
      has_credentials: false,
      no_proxy: null,
      extra_ca_pem: null,
      extra_ca_count: 0,
    }),
    applyNetwork: async (config) => (
      calls.push('applyNetwork'),
      {
        config: {
          http_proxy: config.http_proxy ?? null,
          https_proxy: config.https_proxy ?? null,
          has_credentials: !!config.proxy_username,
          no_proxy: null,
          extra_ca_pem: null,
          extra_ca_count: 0,
        },
        pushed: [],
      }
    ),
    listProviders: async () => providers.map(({ id, name }) => ({ id, name })),
    createProvider: async (p) => {
      calls.push('createProvider');
      const row = { id: `prv_${providers.length + 1}`, name: p.name, body: { ...p } };
      providers.push(row);
      return { id: row.id, name: row.name };
    },
    updateProvider: async (id, patch) => {
      calls.push('updateProvider');
      const row = providers.find((p) => p.id === id)!;
      Object.assign(row.body, patch);
      return { id, name: row.name };
    },
    testProvider: async () => (calls.push('testProvider'), { result: 'ok' }),
    completeOnboarding: async () => void calls.push('completeOnboarding'),
    openFort: () => void calls.push('openFort'),
    openGeneral: () => void calls.push('openGeneral'),
    openNewProject: async () => void calls.push('openNewProject'),
    openTeamFort: () => void calls.push('openTeamFort'),
    localStatus: async () => ({ initialized: true, port_base: 16180, pylon_url: null, services: [], keepers: [] }),
    downloadTools: async () => ({ exit_code: 0, outcome: null }),
    hive: {} as WizardDeps['hive'],
    seal: async () => 'sealed',
    signInChatGpt: async () => ({ status: 'delivered' }),
    cancelChatGpt: () => {},
    onBootProgress: async () => () => {},
    ...over,
  };
  return { deps, calls, saved, providers };
}

async function started(over: Partial<WizardDeps> = {}) {
  const f = fakes(over);
  const c = new WizardController(f.deps);
  await c.init();
  return { ...f, c };
}

describe('before the click', () => {
  it('runs nothing and scans nothing', async () => {
    const { c, calls } = await started();
    await tick();
    expect(c.state.screen).toBe('welcome');
    expect(c.state.stack).toBe('idle');
    expect(calls).toEqual([]);
  });

  it('"New or Existing Fort" offers both ways, starts nothing, and Back returns to welcome', async () => {
    const calls: string[] = [];
    const { c, calls: other } = await started({
      openCloudCreate: () => void calls.push('openCloudCreate'),
      openTeamFort: () => void calls.push('openTeamFort'),
    });
    c.chooseFort();
    expect(c.state).toMatchObject({ screen: 'fort-choice', canGoBack: true, cloudCreate: true });
    c.createCloudFort();
    c.teamFort();
    await tick();
    expect(calls).toEqual(['openCloudCreate', 'openTeamFort']);
    expect(other).toEqual([]);
    c.back();
    expect(c.state).toMatchObject({ screen: 'welcome', direction: 'backward', canGoBack: false });
  });

  it('does not offer a new Cloud Fort where the app may not', async () => {
    const { c } = await started();
    c.chooseFort();
    expect(c.state.cloudCreate).toBe(false);
  });
});

describe('Run Locally', () => {
  it('goes straight to the container setup when there is no other way', async () => {
    const { c, calls } = await started();
    c.runLocally();
    expect(c.state.screen).toBe('provider');
    await tick();
    expect(calls).toEqual(['preflight', 'init', 'signIn']);
    c.back();
    expect(c.state.screen).toBe('welcome');
  });

  it('asks how when Quick Start exists, and runs nothing yet', async () => {
    const quick = vi.fn();
    const { c, calls } = await started({ startQuickLocal: quick });
    c.runLocally();
    await tick();
    expect(c.state).toMatchObject({ screen: 'local-choice', canGoBack: true });
    expect(calls).toEqual([]);
    expect(quick).not.toHaveBeenCalled();
    c.back();
    expect(c.state.screen).toBe('welcome');
  });

  it('Secure Start sets up containers; Back from provider returns to the choice, and again starts no second boot', async () => {
    const quick = vi.fn();
    const { c, calls } = await started({ startQuickLocal: quick });
    c.runLocally();
    c.startLocal();
    expect(c.state.screen).toBe('provider');
    await tick();
    c.back();
    expect(c.state.screen).toBe('local-choice');
    c.startLocal();
    expect(c.state.screen).toBe('provider');
    await tick();
    expect(calls).toEqual(['preflight', 'init', 'signIn']);
    expect(quick).not.toHaveBeenCalled();
  });

  it('Quick Start touches no containers', async () => {
    const quick = vi.fn();
    const { c, calls } = await started({ startQuickLocal: quick });
    c.runLocally();
    c.startQuick();
    await tick();
    expect(quick).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it('a setup that fails while the person is on a choice screen resumes at the provider list', async () => {
    let engine = false;
    const pre = deferred<void>();
    const { c } = await started({
      startQuickLocal: vi.fn(),
      preflight: async () => (await pre.promise, engine ? report() : report({ engine: null, guidance: 'Install Docker.' })),
    });
    c.runLocally();
    c.startLocal();
    c.back();
    expect(c.state.screen).toBe('local-choice');
    pre.resolve();
    await tick();
    expect(c.state.screen).toBe('fix-engine');
    engine = true;
    await c.retry();
    expect(c.state.screen).toBe('provider');
  });
});

describe('Secure Start', () => {
  it('goes to provider at once, then preflight, init and sign-in run in the background', async () => {
    const pre = deferred<LocalPreflightReport>();
    const { c, calls } = await started({ preflight: () => (calls.push('preflight'), pre.promise) });
    c.startLocal();
    expect(c.state.screen).toBe('provider');
    expect(c.state.direction).toBe('forward');
    await tick();
    expect(calls).toEqual(['preflight']);
    pre.resolve(report());
    await tick();
    expect(calls).toEqual(['preflight', 'init', 'signIn']);
    expect(c.state.stack).toBe('ready');
  });

  it('starts an initialized stack instead of initializing it again', async () => {
    const { c, calls } = await started({ preflight: async () => report({ initialized: true }) });
    c.startLocal();
    await tick();
    expect(calls).toContain('signIn');
    expect(calls).not.toContain('init');
  });

  it('passes the engine and port block that preflight chose to init', async () => {
    const init = vi.fn(async () => {});
    const { c } = await started({ init });
    c.startLocal();
    await tick();
    expect(init).toHaveBeenCalledWith({ engineEndpoint: 'unix:///var/run/docker.sock', portBase: 16180 });
  });

  it('is saved as started, so a reopened app resumes', async () => {
    const { c, saved } = await started();
    c.startLocal();
    expect(saved.at(-1)).toMatchObject({ started: true, done: false, step: 'provider' });
  });

  it('clicking it again does not start a second boot', async () => {
    const { c, calls } = await started();
    c.startLocal();
    await tick();
    c.back();
    expect(c.state.screen).toBe('welcome');
    c.startLocal();
    await tick();
    expect(calls.filter((x) => x === 'preflight')).toHaveLength(1);
    expect(c.state.screen).toBe('provider');
  });
});

describe('a missing engine or too little disk', () => {
  it('shows one clear screen, and Try again runs the check again', async () => {
    let engine = false;
    const { c, calls } = await started({
      preflight: async () => (
        calls.push('preflight'),
        engine ? report() : report({ engine: null, guidance: 'Install Docker.' })
      ),
    });
    c.startLocal();
    await tick();
    expect(c.state.screen).toBe('fix-engine');
    expect(c.state.blocker?.text).toBe('Install Docker.');
    expect(calls).not.toContain('init');
    engine = true;
    await c.retry();
    await tick();
    expect(calls.filter((x) => x === 'preflight')).toHaveLength(2);
    expect(calls).toContain('init');
    expect(c.state.stack).toBe('ready');
    expect(c.state.screen).toBe('provider');
  });

  it('blocks on less than 10 GB of free disk', () => {
    const blocker = preflightBlocker(
      report({ resources: { mem_total_bytes: 16 * GIB, disk_free_bytes: 3 * GIB, concurrency_hint: 2, warnings: [] } }),
    );
    expect(blocker?.title).toBe('Not enough disk space');
    expect(blocker?.text).toContain('3.0 GB');
  });

  it('lets a warning about little memory through', () => {
    expect(
      preflightBlocker(
        report({ resources: { mem_total_bytes: 4 * GIB, disk_free_bytes: 50 * GIB, concurrency_hint: 1, warnings: ['little memory'] } }),
      ),
    ).toBeNull();
  });
});

describe('a provider chosen after the stack is up', () => {
  it('goes to starting, saves and tests once, then ready; the key is not kept', async () => {
    const { c, calls, providers } = await started();
    c.startLocal();
    await tick();
    c.choose('openai');
    expect(c.state.screen).toBe('connect-key');
    c.submitKey(`  ${SECRET} `);
    await tick();
    expect(calls.filter((x) => x === 'createProvider')).toHaveLength(1);
    expect(calls.filter((x) => x === 'testProvider')).toHaveLength(1);
    expect(calls.indexOf('createProvider')).toBeGreaterThan(calls.indexOf('signIn'));
    expect(calls.indexOf('testProvider')).toBeGreaterThan(calls.indexOf('createProvider'));
    expect(providers[0].body).toMatchObject({
      name: 'openai',
      kind: 'openai_compatible',
      base_url: 'https://api.openai.com/v1',
      secret: SECRET,
    });
    expect(c.state.screen).toBe('ready');
    expect(c.state.providerSaved).toBe(true);
    expect(c.pending).toBeNull();
    expect(JSON.stringify(c.state)).not.toContain(SECRET);
  });

  it('saves Anthropic as an anthropic provider', async () => {
    const { c, providers } = await started();
    c.startLocal();
    await tick();
    c.choose('claude');
    c.submitKey(SECRET);
    await tick();
    expect(providers[0].body).toMatchObject({ name: 'anthropic', kind: 'anthropic', secret: SECRET });
    expect(providers[0].body).not.toHaveProperty('base_url');
  });

  it('asks for a key when it is empty and does not leave the form', async () => {
    const { c, calls } = await started();
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey('   ');
    await tick();
    expect(c.state.screen).toBe('connect-key');
    expect(c.state.formError).toBeTruthy();
    expect(calls).not.toContain('createProvider');
  });
});

describe('a provider chosen before the stack is up', () => {
  it('keeps the key in memory, waits on starting, and saves once the stack is healthy', async () => {
    const boot = deferred<void>();
    const { c, calls, saved } = await started({
      signIn: async () => (calls.push('signIn'), boot.promise),
    });
    c.startLocal();
    await tick();
    c.choose('claude');
    c.submitKey(SECRET);
    await tick();
    expect(c.state.screen).toBe('starting');
    expect(calls).not.toContain('createProvider');
    expect(c.pending?.draft.secret).toBe(SECRET);
    // Nothing the wizard saved or shows holds the key.
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    expect(JSON.stringify(c.state)).not.toContain(SECRET);

    boot.resolve();
    await tick();
    expect(calls.filter((x) => x === 'createProvider')).toHaveLength(1);
    expect(c.state.screen).toBe('ready');
    expect(c.pending).toBeNull();
  });

  it('the order is: stack up, then save, then test, then ready', async () => {
    const order: string[] = [];
    const boot = deferred<void>();
    const { c } = await started({
      signIn: async () => {
        await boot.promise;
        order.push('stack-up');
      },
      createProvider: async (p) => (order.push('save'), { id: 'prv_1', name: p.name }),
      testProvider: async () => (order.push('test'), { result: 'ok' }),
    });
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey(SECRET);
    boot.resolve();
    await tick();
    expect(order).toEqual(['stack-up', 'save', 'test']);
    expect(c.state.screen).toBe('ready');
  });
});

describe('a failed provider test', () => {
  it('returns to the form with the reason, and a second try updates the same provider', async () => {
    let result: 'ok' | 'sign_in_rejected' = 'sign_in_rejected';
    const { c, calls, providers } = await started({
      testProvider: async () => ({ result }),
    });
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey(SECRET);
    await tick();
    expect(c.state.screen).toBe('connect-key');
    expect(c.state.formError).toContain('did not accept the key');
    expect(c.state.providerSaved).toBe(false);
    expect(c.pending).toBeNull();
    expect(JSON.stringify(c.state)).not.toContain(SECRET);

    result = 'ok';
    c.submitKey('sk-second-key');
    await tick();
    expect(calls.filter((x) => x === 'createProvider')).toHaveLength(1);
    expect(calls).toContain('updateProvider');
    expect(providers).toHaveLength(1);
    expect(providers[0].body.secret).toBe('sk-second-key');
    expect(c.state.screen).toBe('ready');
    expect(c.state.formError).toBeNull();
  });

  it('also shows an error of Flow itself, never the request', async () => {
    const { c } = await started({
      createProvider: async () => {
        throw new Error('model is required');
      },
    });
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey(SECRET);
    await tick();
    expect(c.state.screen).toBe('connect-key');
    expect(c.state.formError).toBe('model is required');
  });

  it('goes back with Back to the provider list from the form', async () => {
    const { c } = await started({ testProvider: async () => ({ result: 'sign_in_rejected' }) });
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey(SECRET);
    await tick();
    expect(c.state.screen).toBe('connect-key');
    expect(c.state.canGoBack).toBe(true);
    c.back();
    expect(c.state.screen).toBe('provider');
    c.back();
    expect(c.state.screen).toBe('welcome');
  });
});

describe('local models', () => {
  const server: LocalLlmServer = {
    kind: 'ollama',
    port: 11434,
    models: ['llama3.1', 'qwen3'],
    base_url: 'http://host.docker.internal:11434',
    openai_base_url: 'http://host.docker.internal:11434/v1',
  };

  it('scans only on a click', async () => {
    const { c, calls } = await started({ scanServers: async () => (calls.push('scan'), [server]) });
    c.startLocal();
    await tick();
    c.choose('local');
    await tick();
    expect(c.state.screen).toBe('connect-local');
    expect(calls).not.toContain('scan');
    await c.scan();
    expect(calls).toContain('scan');
    expect(c.state.screen).toBe('connect-local-found');
  });

  it('a found server connects and goes on with no further click', async () => {
    const { c, providers } = await started({ scanServers: async () => [server] });
    c.startLocal();
    await tick();
    c.choose('local');
    await c.scan();
    c.chooseServer(server);
    await tick();
    expect(providers[0].body).toMatchObject({
      name: 'local-model',
      kind: 'openai_compatible',
      base_url: 'http://host.docker.internal:11434/v1',
      model: 'llama3.1',
    });
    expect(providers[0].body).not.toHaveProperty('secret');
    expect(c.state.screen).toBe('ready');
  });

  it('says so when nothing is found and stays on the form', async () => {
    const { c } = await started();
    c.startLocal();
    await tick();
    c.choose('local');
    await c.scan();
    expect(c.state.screen).toBe('connect-local');
    expect(c.state.scan.note).toContain('No local servers');
  });

  it('a failed test of a found server returns to the form, not the list', async () => {
    const { c } = await started({
      scanServers: async () => [server],
      testProvider: async () => ({ result: 'model_not_found', model: 'llama3.1' }),
    });
    c.startLocal();
    await tick();
    c.choose('local');
    await c.scan();
    c.chooseServer(server);
    await tick();
    expect(c.state.screen).toBe('connect-local');
    expect(c.state.formError).toContain('llama3.1');
    c.back();
    expect(c.state.screen).toBe('provider');
  });

  it('saves a typed address, adding /v1 to a bare one, with an optional key', async () => {
    const { c, providers } = await started();
    c.startLocal();
    await tick();
    c.choose('local');
    c.submitLocal({ address: 'localhost:11434', key: '', model: 'llama3.1' });
    await tick();
    expect(providers[0].body).toMatchObject({ base_url: 'http://localhost:11434/v1', model: 'llama3.1' });
    expect(providers[0].body).not.toHaveProperty('secret');
  });

  it('needs an address and a model', async () => {
    const { c } = await started();
    c.startLocal();
    await tick();
    c.choose('local');
    c.submitLocal({ address: '', key: '', model: 'm' });
    expect(c.state.formError).toContain('address');
    c.submitLocal({ address: 'http://x:1', key: '', model: '' });
    expect(c.state.formError).toContain('model');
    expect(c.state.screen).toBe('connect-local');
  });

  it('normalizes base URLs', () => {
    expect(normalizeBaseUrl('http://localhost:11434')).toBe('http://localhost:11434/v1');
    expect(normalizeBaseUrl('http://x:8000/v1/')).toBe('http://x:8000/v1');
    expect(normalizeBaseUrl('https://gw.example/openai')).toBe('https://gw.example/openai');
  });
});

describe('skip for now', () => {
  it('finishes setup without an agent once the stack is up', async () => {
    const { c, calls, saved } = await started();
    c.startLocal();
    await tick();
    c.skip();
    expect(c.state.screen).toBe('ready');
    expect(c.state.providerSaved).toBe(false);
    expect(saved.at(-1)).toMatchObject({ skipped: true, step: 'ready', providerSaved: false });
    await c.openWorkFort();
    expect(calls).toContain('openFort');
    expect(calls).not.toContain('completeOnboarding');
    expect(saved.at(-1)).toMatchObject({ done: true });
  });

  it('waits on starting while the stack is still coming up, then shows ready', async () => {
    const boot = deferred<void>();
    const { c } = await started({ signIn: () => boot.promise });
    c.startLocal();
    await tick();
    c.skip();
    expect(c.state.screen).toBe('starting');
    boot.resolve();
    await tick();
    expect(c.state.screen).toBe('ready');
  });
});

describe('Open WorkFort', () => {
  async function ready(over: Partial<WizardDeps> = {}) {
    const f = await started(over);
    f.c.startLocal();
    await tick();
    f.c.choose('openai');
    f.c.submitKey(SECRET);
    await tick();
    expect(f.c.state.screen).toBe('ready');
    return f;
  }

  it('starts the first agent, then marks the wizard done', async () => {
    const { c, calls, saved } = await ready();
    await c.openWorkFort();
    expect(calls.at(-1)).toBe('completeOnboarding');
    expect(saved.at(-1)).toMatchObject({ done: true, providerSaved: true });
  });

  it('shows the error with a retry and a way to open #general anyway', async () => {
    let fail = true;
    const { c, calls } = await ready({
      completeOnboarding: async () => {
        if (fail) throw new Error('hive is not answering');
      },
    });
    await c.openWorkFort();
    expect(c.state.open).toBe('failed');
    expect(c.state.openError).toBe('hive is not answering');
    expect(c.state.screen).toBe('ready');

    fail = false;
    await c.openWorkFort();
    expect(c.state.open).toBe('idle');
    expect(c.state.openError).toBeNull();

    fail = true;
    await c.openWorkFort();
    await c.openGeneralAnyway();
    expect(calls.at(-1)).toBe('openGeneral');
  });

  it('goes on to a new project once the first agent started, and not before', async () => {
    let fail = true;
    const { c, calls } = await ready({ completeOnboarding: async () => { if (fail) throw new Error('hive is not answering'); } });
    await c.newProject();
    expect(c.state.open).toBe('failed');
    expect(calls).not.toContain('openNewProject');
    fail = false;
    await c.newProject();
    expect(calls.at(-1)).toBe('openNewProject');
  });

  it('"Add another provider" returns to the list and Back returns to ready', async () => {
    const { c } = await ready();
    c.addAnother();
    expect(c.state.screen).toBe('provider');
    expect(c.state.canGoBack).toBe(true);
    c.back();
    expect(c.state.screen).toBe('ready');
  });
});

describe('resume', () => {
  const saved = (over: Partial<PersistedWizardState>): PersistedWizardState => ({
    version: 1,
    started: true,
    providerSaved: false,
    skipped: false,
    done: false,
    step: 'provider',
    ...over,
  });

  it('continues at the provider list when setup had started but no provider was saved', async () => {
    const { c, calls } = await started({ loadState: async () => saved({}) });
    expect(c.state.screen).toBe('provider');
    await tick();
    expect(calls).toContain('preflight');
    expect(c.state.stack).toBe('ready');
  });

  it('continues at ready, through starting, when a provider was saved', async () => {
    const boot = deferred<void>();
    const { c } = await started({
      loadState: async () => saved({ providerSaved: true, step: 'ready' }),
      signIn: () => boot.promise,
    });
    expect(c.state.screen).toBe('starting');
    expect(c.state.providerSaved).toBe(true);
    boot.resolve();
    await tick();
    expect(c.state.screen).toBe('ready');
  });

  it('continues at ready after a skip', async () => {
    const { c } = await started({ loadState: async () => saved({ skipped: true, step: 'ready' }) });
    await tick();
    expect(c.state.screen).toBe('ready');
    expect(c.state.providerSaved).toBe(false);
  });

  it('starts at welcome, running nothing, when the wizard never started', async () => {
    const { c, calls } = await started({ loadState: async () => saved({ started: false, step: 'welcome' }) });
    await tick();
    expect(c.state.screen).toBe('welcome');
    expect(calls).toEqual([]);
  });

  it('shows nothing when the wizard is done', async () => {
    const { c, calls } = await started({ loadState: async () => saved({ done: true }) });
    expect(c.state.finished).toBe(true);
    expect(calls).toEqual([]);
  });

  it('survives an unreadable saved state', async () => {
    const { c } = await started({
      loadState: async () => {
        throw new Error('disk');
      },
    });
    expect(c.state.screen).toBe('welcome');
  });
});

describe('what is saved holds no secret', () => {
  it('saves only the places reached, at every step of a full run', async () => {
    const { c, saved } = await started({
      testProvider: async () => ({ result: 'ok' }),
    });
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey(SECRET);
    await tick();
    await c.openWorkFort();
    expect(saved.length).toBeGreaterThan(2);
    for (const s of saved) {
      expect(Object.keys(s ?? {}).sort()).toEqual(['done', 'providerSaved', 'skipped', 'started', 'step', 'version']);
    }
    expect(JSON.stringify(saved)).not.toContain(SECRET);
  });

  it('a typed local key stays out of the state and the saved state too', async () => {
    const { c, saved, providers } = await started();
    c.startLocal();
    await tick();
    c.choose('local');
    c.submitLocal({ address: 'http://gw:1/v1', key: SECRET, model: 'm' });
    expect(JSON.stringify(c.state)).not.toContain(SECRET);
    await tick();
    expect(providers[0].body.secret).toBe(SECRET);
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    expect(JSON.stringify(c.state)).not.toContain(SECRET);
  });
});

describe('connection failures and proxy settings', () => {
  it('opens the network screen by itself when the setup cannot connect, and retries after saving', async () => {
    let up = false;
    const { c, calls } = await started({
      init: async () => {
        calls.push('init');
        if (!up) throw new Error('pulling image: Get "https://ghcr.io/v2/": x509: certificate signed by unknown authority');
      },
    });
    c.startLocal();
    await tick();
    expect(c.state.screen).toBe('fix-network');
    expect(c.state.networkError).toContain('x509');
    up = true;
    await c.saveAndRetry({ address: 'http://proxy.example:3128', user: 'u', password: 'p', caPem: null });
    await tick();
    expect(calls).toContain('applyNetwork');
    expect(calls.filter((x) => x === 'init')).toHaveLength(2);
    expect(c.state.stack).toBe('ready');
    expect(c.state.screen).toBe('provider');
  });

  it('a pending provider is saved after the retry', async () => {
    let up = false;
    const { c, providers } = await started({
      init: async () => {
        if (!up) throw new Error('dial tcp: lookup ghcr.io: no such host');
      },
    });
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey(SECRET);
    await tick();
    expect(c.state.screen).toBe('fix-network');
    up = true;
    await c.saveAndRetry({ address: '', user: '', password: '', caPem: null });
    await tick();
    expect(providers).toHaveLength(1);
    expect(c.state.screen).toBe('ready');
  });

  it('the proxy screen is quiet: Save returns to the same screen with nothing lost', async () => {
    const { c, calls } = await started();
    c.startLocal();
    await tick();
    c.choose('openai');
    expect(c.state.screen).toBe('connect-key');
    await c.openProxy();
    expect(c.state.screen).toBe('proxy');
    await c.saveProxy({ address: 'http://proxy.example:3128', user: '', password: '', caPem: null });
    expect(c.state.screen).toBe('connect-key');
    expect(c.state.providerId).toBe('openai');
    expect(calls).toContain('applyNetwork');
    c.back();
    expect(c.state.screen).toBe('provider');
  });

  it('Back from the proxy screen also returns to the same screen', async () => {
    const { c } = await started();
    c.startLocal();
    await tick();
    c.choose('claude');
    await c.openProxy();
    c.back();
    expect(c.state.screen).toBe('connect-key');
  });

  it('retries a failed stack when proxy settings are saved from the proxy screen', async () => {
    let up = false;
    const { c, calls } = await started({
      init: async () => {
        calls.push('init');
        if (!up) throw new Error('proxy authentication required');
      },
    });
    c.startLocal();
    await tick();
    expect(c.state.screen).toBe('fix-network');
    await c.openProxy();
    up = true;
    await c.saveProxy({ address: 'http://proxy:1', user: 'u', password: 'p', caPem: null });
    await tick();
    expect(c.state.stack).toBe('ready');
  });

  it('keeps a saved password when none is typed', async () => {
    const applyNetwork = vi.fn(async (config) => ({
      config: { http_proxy: config.http_proxy, https_proxy: config.https_proxy, has_credentials: true, no_proxy: null, extra_ca_pem: null, extra_ca_count: 0 },
      pushed: [],
    }));
    const { c } = await started({
      getNetwork: async () => ({
        http_proxy: 'http://proxy:1',
        https_proxy: 'http://proxy:1',
        has_credentials: true,
        no_proxy: null,
        extra_ca_pem: null,
        extra_ca_count: 0,
      }),
      applyNetwork,
    });
    c.startLocal();
    await tick();
    await c.openProxy();
    await c.saveProxy({ address: 'http://proxy:2', user: '', password: '', caPem: null });
    expect(applyNetwork).toHaveBeenCalledWith(
      expect.objectContaining({ proxy_password: null, proxy_username: null, http_proxy: 'http://proxy:2' }),
      true,
    );
  });

  it('a failed save stays on the screen with the reason', async () => {
    const { c } = await started({
      applyNetwork: async () => {
        throw new Error('the HTTP proxy is not a URL');
      },
    });
    c.startLocal();
    await tick();
    await c.openProxy();
    expect(await c.saveProxy({ address: 'nope', user: '', password: '', caPem: null })).toBe(false);
    expect(c.state.screen).toBe('proxy');
    expect(c.state.proxyError).toContain('not a URL');
  });

  it('tells connection failures from others', () => {
    expect(looksLikeNetworkFailure('x509: certificate signed by unknown authority')).toBe(true);
    expect(looksLikeNetworkFailure('dial tcp 1.2.3.4:443: i/o timeout')).toBe(true);
    expect(looksLikeNetworkFailure('the container engine did not answer')).toBe(false);
  });

  it('other failures get one clear screen, not the network one', async () => {
    const { c } = await started({
      init: async () => {
        throw new Error('port 16180 is already in use');
      },
    });
    c.startLocal();
    await tick();
    expect(c.state.screen).toBe('fix-engine');
    expect(c.state.blocker?.text).toContain('16180');
  });
});

describe('progress', () => {
  it('moves forward from boot-progress events and never back', async () => {
    const hold = deferred<void>();
    let emit!: (p: { step: string; status: 'running' | 'done' | 'error'; message: string }) => void;
    const { c } = await started({
      onBootProgress: async (h) => {
        emit = h;
        return () => {};
      },
      init: () => hold.promise,
    });
    c.startLocal();
    await tick();
    emit({ step: 'pull', status: 'running', message: 'Pulling images' });
    const a = c.state.progress;
    emit({ step: 'start', status: 'running', message: 'Starting services' });
    const b = c.state.progress;
    emit({ step: 'pull', status: 'done', message: 'Pulled' });
    expect(b).toBeGreaterThan(a);
    expect(c.state.progress).toBe(b);
    expect(c.state.progress).toBeLessThan(100);
    hold.resolve();
    await tick();
    expect(c.state.progress).toBe(100);
  });
});

describe('rework 1', () => {
  const make = (over: Partial<WizardDeps> = {}) => new WizardController(fakes(over).deps);
  const gate = () => {
    const d = deferred<void>();
    return { p: d.promise, open: () => d.resolve(), fail: (e: unknown) => d.reject(e) };
  };

  it('A1 Back from proxy opened on starting returns to starting', async () => {
    const c = make({ init: () => gate().p });
    await c.init();
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey('k');
    expect(c.state.screen).toBe('starting');
    await c.openProxy();
    c.back();
    expect(c.state.screen).toBe('starting');
  });

  it('A2 proxy has Back when opened on starting after a resume', async () => {
    const c = make({
      init: () => gate().p,
      loadState: async () => ({ version: 1, started: true, providerSaved: true, skipped: false, done: false, step: 'ready' }),
    });
    await c.init();
    await tick();
    expect(c.state.screen).toBe('starting');
    await c.openProxy();
    expect(c.state.canGoBack).toBe(true);
  });

  it('A3 Save from proxy returns to where it was opened', async () => {
    const c = make({ init: () => gate().p });
    await c.init();
    c.startLocal();
    await tick();
    c.choose('openai');
    c.submitKey('k');
    await c.openProxy();
    await c.saveProxy({ address: 'http://p:1', user: '', password: '', caPem: null });
    expect(c.state.screen).toBe('starting');
  });

  it('B finishing setup does not pull the person off the proxy form', async () => {
    const g = gate();
    const c = make({ init: () => g.p });
    await c.init();
    c.startLocal();
    await tick();
    c.skip();
    await c.openProxy();
    g.open();
    await tick();
    await tick();
    expect(c.state.screen).toBe('proxy');
    c.back();
    expect(c.state.screen).toBe('ready');
  });

  it('C a failure while on proxy is still shown after Back', async () => {
    const g = gate();
    const c = make({ init: () => g.p });
    await c.init();
    c.startLocal();
    await tick();
    await c.openProxy();
    g.fail(new Error('dial tcp: i/o timeout'));
    await tick();
    await tick();
    c.back();
    expect(c.state.screen).toBe('fix-network');
  });

  it('D a scan that ends after Back does not pull the person forward', async () => {
    let done!: (v: unknown) => void;
    const c = make({ scanServers: () => new Promise((r) => { done = r as never; }) as never });
    await c.init();
    c.startLocal();
    await tick();
    c.choose('local');
    void c.scan();
    c.back();
    expect(c.state.screen).toBe('provider');
    done([{ kind: 'ollama', port: 1, models: ['m'], base_url: 'a', openai_base_url: 'b' }]);
    await tick();
    expect(c.state.screen).toBe('provider');
  });

  it('E an unreachable hosted provider opens the network screen', async () => {
    const c = make({ testProvider: async () => ({ result: 'unreachable' }) as never });
    await c.init();
    c.startLocal();
    await tick();
    await tick();
    c.choose('openai');
    c.submitKey('k');
    await tick();
    await tick();
    await tick();
    expect(c.state.screen).toBe('fix-network');
    expect(c.pending?.draft.secret).toBe('k');
  });

  it('E2 Try again on the network screen tests the provider again', async () => {
    let n = 0;
    const f = fakes({ testProvider: async () => ({ result: n++ === 0 ? 'unreachable' : 'ok' }) as never });
    const c = new WizardController(f.deps);
    await c.init();
    c.startLocal();
    await tick();
    await tick();
    c.choose('openai');
    c.submitKey('k');
    await tick();
    await tick();
    await tick();
    expect(c.state.screen).toBe('fix-network');
    await c.saveAndRetry({ address: '', user: '', password: '', caPem: null });
    await tick();
    expect(c.state.screen).toBe('ready');
    expect(c.pending).toBeNull();
    expect(n).toBe(2);
  });

  it('E3 an unreachable local server returns to its form', async () => {
    const c = make({ testProvider: async () => ({ result: 'unreachable' }) as never });
    await c.init();
    c.startLocal();
    await tick();
    await tick();
    c.choose('local');
    c.submitLocal({ address: 'localhost:11434', key: '', model: 'm' });
    await tick();
    await tick();
    await tick();
    expect(c.state.screen).toBe('connect-local');
  });

  it('F model_not_found returns to the key form with a Model field', async () => {
    const models: string[] = [];
    let first = true;
    const f = fakes({
      testProvider: async () => ({ result: first ? 'model_not_found' : 'ok', model: 'gpt-6.2-sol' }) as never,
      createProvider: async (p) => (models.push(p.model), { id: 'prv_1', name: p.name }),
      updateProvider: async (id, p) => (models.push(String(p.model)), { id, name: 'openai' }),
      listProviders: async () => (models.length ? [{ id: 'prv_1', name: 'openai' }] : []),
    });
    const c = new WizardController(f.deps);
    await c.init();
    c.startLocal();
    await tick();
    await tick();
    c.choose('openai');
    expect(c.state.modelPrompt).toBeNull();
    c.submitKey('k');
    await tick();
    await tick();
    await tick();
    expect(c.state.screen).toBe('connect-key');
    expect(c.state.modelPrompt).toBe('gpt-6.2-sol');
    first = false;
    c.submitKey('k', 'gpt-other');
    await tick();
    await tick();
    await tick();
    expect(models).toEqual(['gpt-6.2-sol', 'gpt-other']);
    expect(c.state.screen).toBe('ready');
    expect(c.state.modelPrompt).toBeNull();
  });

  it('G OpenAI defaults to gpt-6.2-sol', async () => {
    const f = fakes();
    const c = new WizardController(f.deps);
    await c.init();
    c.startLocal();
    await tick();
    await tick();
    c.choose('openai');
    c.submitKey('k');
    await tick();
    await tick();
    expect(f.providers[0].body.model).toBe('gpt-6.2-sol');
  });
});
