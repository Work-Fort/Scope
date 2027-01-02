// SPDX-License-Identifier: Apache-2.0
/**
 * The Local WorkFort onboarding wizard in a real browser, with the
 * app's commands, Flow and Hive replaced by fakes: every provider by
 * subscription and by API key, a found local
 * server, the proxy path, resume, and "already has a fort, no wizard".
 * Set `ONBOARDING_SCREENSHOTS=<dir>` to also save a screenshot of every screen.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { installHostMock } from './harness';
import { savedSettings, saveSettings } from './settings';

const SHOTS = process.env.ONBOARDING_SCREENSHOTS;
const KEY = 'sk-e2e-SECRET-9f3a1c';
const FLOW = '/forts/local/api/flow/v1/agent-providers';

interface Mock {
  calls: { cmd: string; args: any }[];
  state: unknown;
  initialized: boolean;
  initFailures: number;
  servers: unknown[];
  emit?: (event: string, payload: unknown) => void;
}

interface Options {
  mode?: 'desktop' | 'web';
  forts?: string[];
  /** How many times `local_init` fails with a connection error first. */
  initFailures?: number;
  engine?: boolean;
  servers?: unknown[];
  theme?: 'dark' | 'light';
  /** The sign-in keeper is on (`local_status` lists it) and Hive is faked. */
  hive?: HiveFake;
}

/** Answers the Local WorkFort commands the wizard calls; everything on `window.__wz`. */
function mockLocalWorkFort(opts: { initFailures: number; engine: boolean; servers: unknown[]; keepers: boolean; kinds: string[] }): void {
  const w = window as any;
  const saved = localStorage.getItem('__wz_state');
  const wz = (w.__wz = {
    calls: [] as { cmd: string; args: unknown }[],
    state: saved ? JSON.parse(saved) : null,
    initialized: localStorage.getItem('__wz_initialized') === '1',
    initFailures: opts.initFailures,
    servers: opts.servers,
  });
  const report = () => ({
    engine: opts.engine ? { flavor: 'docker', arch: 'amd64', mem_total: 17179869184 } : null,
    engine_endpoint: opts.engine ? 'unix:///var/run/docker.sock' : null,
    arch_supported: true,
    resources: opts.engine
      ? { mem_total_bytes: 17179869184, disk_free_bytes: 200 * 2 ** 30, concurrency_hint: 2, warnings: [] }
      : null,
    port_block: { base: 16180, size: 10 },
    port_error: null,
    host_alias: 'host.docker.internal',
    initialized: wz.initialized,
    guidance: opts.engine
      ? null
      : 'No Docker or Podman was found. Install Docker Desktop, OrbStack, Colima or Podman Desktop, start it, and run the check again.',
  });
  const answer = async (cmd: string, args: any) => {
    if (cmd.startsWith('local_')) wz.calls.push({ cmd, args });
    switch (cmd) {
      case 'check_oidc_session':
        return { authenticated: true, identity: { role: 'admin' } };
      case 'get_oidc_session':
        return null;
      case 'local_wizard_state_get':
        return wz.state;
      case 'local_wizard_state_set':
        wz.state = args.state;
        localStorage.setItem('__wz_state', JSON.stringify(args.state));
        return null;
      case 'local_preflight':
        return report();
      case 'local_init': {
        w.__host.emit('local://boot-progress', { step: 'pull', status: 'running', message: 'Pulling images' });
        if (wz.initFailures > 0) {
          wz.initFailures -= 1;
          throw 'pulling image: Get "https://ghcr.io/v2/": x509: certificate signed by unknown authority';
        }
        wz.initialized = true;
        localStorage.setItem('__wz_initialized', '1');
        return { id: 'local' };
      }
      case 'local_start':
        return { initialized: true, port_base: 16180, pylon_url: 'http://127.0.0.1:16180', services: [] };
      case 'local_status':
        return {
          initialized: wz.initialized,
          port_base: 16180,
          pylon_url: null,
          services: [],
          keepers: opts.keepers
            ? ['auth-keeper', 'login-keeper'].map((name) => ({ name, enabled: true, has_key: true, state: 'running', kinds: name === 'login-keeper' ? opts.kinds : [] }))
            : [],
        };
      case 'local_download_tools': {
        const byKind: Record<string, string[]> = { claude: ['claude', 'claude-agent-acp'], github_copilot: ['copilot'] };
        const names = byKind[args.kind] ?? ['agy'];
        return {
          exit_code: 0,
          outcome: {
            ok: true,
            interrupted: false,
            network_problem: false,
            tools: names.map((name) => ({ name, state: 'ok', ok: true })),
          },
        };
      }
      case 'start_provider_sign_in':
        wz.calls.push({ cmd, args });
        // The person is in the browser until the test ends it.
        return new Promise((resolve) => {
          w.__wzBrowser = resolve;
        });
      case 'cancel_provider_sign_in':
        wz.calls.push({ cmd, args });
        w.__wzBrowser?.({ status: 'cancelled' });
        return null;
      case 'local_scan_llm_servers':
        return wz.servers;
      case 'local_get_network_config':
        return {
          http_proxy: null,
          https_proxy: null,
          has_credentials: false,
          no_proxy: null,
          extra_ca_pem: null,
          extra_ca_count: 0,
        };
      case 'local_apply_network_config':
        return { config: { ...args.config, has_credentials: !!args.config.proxy_username, extra_ca_count: 0 }, pushed: [] };
      case 'local_bootstrap_onboarding_agent':
        return { agent_id: 'local-worker-onboarding', created: true, status: 'waking' };
      default:
        return null;
    }
  };
  w.__host.commands = new Proxy({}, { get: (_, cmd: string) => (args: any) => answer(cmd, args) });
}

const HIVE = '/forts/local/api/hive';
/** The public key of a throw-away age identity: the answer is really encrypted to it. */
const AGE_KEY = 'age1fwa53dqzy5fmfe4ham0hnalydd4vx0vs82z0whg9wkxwew889qssue55tq';
const LINK = 'https://sign-in.example/oauth?state=LINK-SECRET-31';
const USER_CODE = 'CODE-SECRET-7788';
const ANSWER = 'ANSWER-SECRET-5502';
/** When the fake sign-in started: now, or a fixed time so that review screenshots don't change. */
const STARTED = SHOTS ? new Date('2026-12-21T10:00:00Z') : new Date();
const STARTED_AT = STARTED.toISOString();
const IN_TWO_HOURS = new Date(STARTED.getTime() + 2 * 3_600_000).toISOString();

/** What Hive answers; the tests change `snap` to play the keeper. */
interface HiveFake {
  /** The account kinds that the stack's login keeper serves (`local_status`). */
  kinds: string[];
  settings: Record<string, unknown>;
  accounts: { name: string; kind: string; keeper?: string | null }[];
  snap: Record<string, unknown>;
  models: unknown[];
  profile: Record<string, unknown> | null;
  saved: Record<string, unknown> | null;
  sealed: { request_id: string; sealed: string }[];
  /** What happens when the answer arrives (the keeper checking it). */
  onSealed?: (h: HiveFake) => void;
  failProfile: boolean;
  starts: string[];
}

/** What the login keeper of this release serves, as `local_status` passes it on. */
const SHIPPED_KINDS: string[] = JSON.parse(readFileSync(new URL('../../../go/scope/internal/local/stack/local-stack.json', import.meta.url), 'utf8'))
  .keepers['login-keeper'].kinds;

const newHive = (): HiveFake => ({
  kinds: [...SHIPPED_KINDS],
  settings: { default_keeper: 'auth-keeper', default_login_keeper: 'login-keeper', local_worker_team_id: 'team-local' },
  accounts: [],
  snap: { state: 'sign_in_required', connected: false },
  models: [],
  profile: null,
  saved: null,
  sealed: [],
  failProfile: false,
  starts: [],
});

const signInRequest = (over: Record<string, unknown> = {}) => ({
  request_id: 'req-1',
  account_id: 'antigravity',
  host_id: 'host-1',
  public_key: AGE_KEY,
  expires_at: IN_TWO_HOURS,
  url: LINK,
  user_code: USER_CODE,
  needs_input: true,
  ...over,
});

/** A device sign-in: the code is typed on GitHub's page, nothing comes back. */
const DEVICE_LINK = 'https://github.com/login/device';
const DEVICE_CODE = 'WDJB-MJHT';
const deviceRequest = () =>
  signInRequest({ account_id: 'copilot', url: DEVICE_LINK, user_code: DEVICE_CODE, needs_input: false });

async function routeHive(page: Page, hive: HiveFake) {
  await page.route(
    (u) => u.pathname.startsWith(HIVE),
    async (r) => {
      const req = r.request();
      const path = new URL(req.url()).pathname.slice(HIVE.length);
      const m = req.method();
      const json = (body: unknown, status = 200) => r.fulfill({ status, json: body });
      if (path === '/v1/catalog/sign-in-settings') return json(hive.settings);
      if (path === '/v1/catalog/accounts' && m === 'GET') return json(hive.accounts);
      if (path === '/v1/catalog/accounts' && m === 'POST') {
        hive.accounts.push(req.postDataJSON());
        return json(req.postDataJSON(), 201);
      }
      const acct = path.match(/^\/v1\/catalog\/accounts\/([^/]+)\/(sign-in(?:\/start|\/sealed)?|models)$/);
      if (acct) {
        const [, name, what] = acct;
        if (what === 'sign-in' && m === 'GET') return json(hive.snap);
        if (what === 'sign-in/start' && m === 'POST') {
          hive.starts.push(name);
          return json({}, 202);
        }
        if (what === 'sign-in/sealed' && m === 'POST') {
          hive.sealed.push(req.postDataJSON());
          hive.onSealed?.(hive);
          return json({}, 202);
        }
        if (what === 'models') return json(hive.models);
      }
      if (path === '/v1/teams/team-local/profile') {
        // Like Hive: 200 with `{team_id, profile?, ...}`, also with no default.
        if (m === 'GET') {
          return json(
            hive.profile
              ? { team_id: 'team-local', profile: hive.profile, updated_at: 'then', updated_by: 'someone' }
              : { team_id: 'team-local' },
          );
        }
        if (m === 'PUT') {
          if (hive.failProfile) return json({ title: 'Error', detail: 'Hive could not save the default' }, 500);
          const body = req.postDataJSON() as Record<string, unknown>;
          const extra = Object.keys(body).filter((k) => !['account', 'model', 'settings'].includes(k));
          if (extra.length > 0) {
            return json({ title: 'Unprocessable Entity', detail: `unexpected property: ${extra.join(', ')}` }, 422);
          }
          hive.saved = body;
          return json({ team_id: 'team-local', profile: body });
        }
      }
      return json({ title: 'Not Found', detail: 'no such route' }, 404);
    },
  );
}

interface Flow {
  providers: { id: string; body: any }[];
  tests: string[];
  testResult: string;
}

async function setup(page: Page, flow: Flow, opts: Options = {}) {
  const mode = opts.mode ?? 'desktop';
  await saveSettings(page, { 'wf-theme': opts.theme ?? 'dark' });
  if (mode === 'desktop') {
    await page.addInitScript(installHostMock);
    await page.addInitScript(mockLocalWorkFort, {
      initFailures: opts.initFailures ?? 0,
      engine: opts.engine ?? true,
      servers: opts.servers ?? [],
      keepers: !!opts.hive,
      kinds: opts.hive?.kinds ?? [],
    });
  }
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route(
    (u) => u.pathname === '/api/forts',
    async (r) => {
      // Like the desktop app: the local fort is listed once it has a stored
      // session (after setup started), next to `default`.
      const names =
        opts.forts ??
        ((await page.evaluate(() => (window as any).__wz?.initialized)) ? ['local'] : []);
      await r.fulfill({ json: names.map((name) => ({ name, local: false })) });
    },
  );
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(
    (u) => u.pathname.startsWith('/forts/') && u.pathname.includes('/api/') && !u.pathname.includes('/flow/') && !u.pathname.includes('/hive/'),
    async (r) => {
      const path = new URL(r.request().url()).pathname.replace(/^\/forts\/[^/]+\/api/, '');
      if (path === '/services') return r.fulfill({ json: { fort: 'x', services: [], conflicts: [] } });
      if (path === '/session') return r.fulfill({ json: { authenticated: true, role: 'admin' } });
      if (path === '/theme') return r.fulfill({ status: 204 });
      return r.fulfill({ status: 404, body: 'not found' });
    },
  );
  if (opts.hive) await routeHive(page, opts.hive);
  await page.route(
    (u) => u.pathname.startsWith(FLOW),
    async (r) => {
      const req = r.request();
      const path = new URL(req.url()).pathname.slice(FLOW.length);
      if (path === '' && req.method() === 'GET') {
        return r.fulfill({ json: flow.providers.map((p) => ({ id: p.id, name: p.body.name })) });
      }
      if (path === '' && req.method() === 'POST') {
        const body = req.postDataJSON();
        const id = `prv_${flow.providers.length + 1}`;
        flow.providers.push({ id, body });
        return r.fulfill({ status: 201, json: { id, name: body.name, is_default: flow.providers.length === 1 } });
      }
      if (path.endsWith('/test') && req.method() === 'POST') {
        flow.tests.push(path.split('/')[1]);
        return r.fulfill({ json: { result: flow.testResult, model: 'm', duration_ms: 12 } });
      }
      if (req.method() === 'PATCH') {
        const p = flow.providers.find((x) => path === `/${x.id}`);
        if (p) Object.assign(p.body, req.postDataJSON());
        return r.fulfill({ json: { id: p?.id, name: p?.body.name } });
      }
      return r.fulfill({ status: 404, json: { title: 'Not Found', detail: 'no such provider' } });
    },
  );
}

/**
 * Gives the app a Quick Start, which no build has yet: adds `startQuickLocal` to
 * the wizard's dependencies as the dev server sends them. It records its calls.
 */
async function withQuickStart(page: Page) {
  await page.route(
    (u) => u.pathname.endsWith('/src/lib/onboarding/deps.ts'),
    async (r) => {
      const response = await r.fetch();
      const source = await response.text();
      const body = source.replace(
        /\bopenTeamFort:/,
        "startQuickLocal: () => window.__wz.calls.push({ cmd: 'quick_start', args: null }), openTeamFort:",
      );
      expect(body).not.toBe(source);
      await r.fulfill({ response, body });
    },
  );
}
const CLOUD_URL = 'https://workfort.app';
const quickDialog = (page: Page) => page.locator('[data-dialog="quick-start-confirm"]');
const back = (page: Page) => page.locator('void-button[aria-label="Back"]').click();
/** What ran, without reading the saved state. */
const ran = async (page: Page) => (await names(page)).filter((c) => c !== 'local_wizard_state_get');

const newFlow = (): Flow => ({ providers: [], tests: [], testResult: 'ok' });
const wizard = (page: Page) => page.locator('[data-onboarding-wizard]');
/**
 * The wizard is on this screen and at rest. While one screen replaces another, both take up
 * room and the wizard scrolls, so the footer's buttons move. Clicks wait until that is over.
 */
async function screenIs(page: Page, name: string) {
  await expect(wizard(page)).toHaveAttribute('data-screen', name);
  await expect(page.locator('void-deck-item[motion]')).toHaveCount(0);
}
/** Chooses a provider and then how to connect it. */
async function choose(page: Page, provider: string, method: 'subscription' | 'key') {
  await page.locator(`void-row[data-provider="${provider}"]`).click();
  await screenIs(page, 'connect-method');
  await page.locator(`void-row[data-method="${method}"]`).click();
}
const calls = (page: Page) => page.evaluate(() => (window as any).__wz.calls as { cmd: string; args: any }[]);
const names = async (page: Page) => (await calls(page)).map((c) => c.cmd);

/** Saves a review screenshot (resting state: no focus ring, nothing hovered). */
async function shot(page: Page, name: string, theme: string, narrow = false) {
  if (!SHOTS || !test.info().title.startsWith('review screenshots')) return;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}/${name}-${theme}${narrow ? '-narrow' : ''}.png` });
}

async function noSecretLeft(page: Page) {
  const stored = await page.evaluate(() =>
    JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href + JSON.stringify((window as any).__wz.state),
  );
  expect(stored).not.toContain(KEY);
  expect(JSON.stringify([...savedSettings(page)])).not.toContain(KEY);
  const local = JSON.stringify(await calls(page));
  expect(local).not.toContain(KEY);
}

test.describe('onboarding wizard, desktop app with no fort', () => {
  test('OpenAI path: nothing runs before the click, then key, ready and Open WorkFort', async ({ page }) => {
    const flow = newFlow();
    await setup(page, flow);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await screenIs(page, 'welcome');
    await expect(page.locator('[data-wizard-run-locally]')).toBeVisible();
    // Nothing but the saved-state read has run, and nothing was scanned.
    await page.waitForTimeout(300);
    expect(await names(page)).toEqual(['local_wizard_state_get', 'local_wizard_state_get']);
    await shot(page, 'welcome', 'dark');

    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'provider');
    await expect.poll(() => names(page)).toEqual(
      expect.arrayContaining(['local_preflight', 'local_init']),
    );
    expect(await names(page)).not.toContain('local_scan_llm_servers');
    await shot(page, 'provider', 'dark');
    await expect(page.locator('void-row[data-provider]')).toHaveCount(4);

    // No sign-in keeper: the key is the only way, so nothing is asked.
    await page.locator('void-row[data-provider="openai"]').click();
    await screenIs(page, 'connect-key');
    // The deck focuses the field of the new screen.
    await expect(page.locator('[data-wizard-key] input')).toBeFocused();
    await shot(page, 'connect-key', 'dark');
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.keyboard.press('Enter');
    await screenIs(page, 'ready');
    await shot(page, 'ready', 'dark');

    expect(flow.providers).toHaveLength(1);
    expect(flow.providers[0].body).toMatchObject({
      name: 'openai',
      kind: 'openai_compatible',
      base_url: 'https://api.openai.com/v1',
      secret: KEY,
    });
    expect(flow.tests).toEqual(['prv_1']);
    await noSecretLeft(page);
    await expect(page.locator('[data-wizard-key] input')).toHaveValue('');

    await page.locator('[data-wizard-open]').click();
    await expect.poll(() => page.url()).toContain('/forts/local/chat');
    expect(await names(page)).toContain('local_bootstrap_onboarding_agent');
    expect(await page.evaluate(() => (window as any).__wz.state)).toMatchObject({ done: true, providerSaved: true });
  });

  test('a rejected key returns to the form with the reason and what was typed', async ({ page }) => {
    const flow = newFlow();
    flow.testResult = 'sign_in_rejected';
    await setup(page, flow);
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="claude"]').click();
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.keyboard.press('Enter');
    await screenIs(page, 'connect-key');
    await expect(page.getByText('did not accept the key')).toBeVisible();
    await expect(page.locator('[data-wizard-key] input')).toHaveValue(KEY);
    flow.testResult = 'ok';
    await page.keyboard.press('Enter');
    await screenIs(page, 'ready');
    expect(flow.providers).toHaveLength(1);
    expect(flow.providers[0].body.kind).toBe('anthropic');
  });

  test('found local server: scan only on a click, one click connects', async ({ page }) => {
    const flow = newFlow();
    const servers = [
      { kind: 'ollama', port: 11434, models: ['llama3.1', 'qwen3', 'phi4'], base_url: 'http://host.docker.internal:11434', openai_base_url: 'http://host.docker.internal:11434/v1' },
      { kind: 'llama_cpp', port: 8080, models: ['gguf'], base_url: 'http://host.docker.internal:8080', openai_base_url: 'http://host.docker.internal:8080/v1' },
    ];
    await setup(page, flow, { servers });
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="local"]').click();
    await screenIs(page, 'connect-local');
    await shot(page, 'connect-local', 'dark');
    expect(await names(page)).not.toContain('local_scan_llm_servers');

    await page.locator('[data-wizard-scan]').click();
    await screenIs(page, 'connect-local-found');
    await expect(page.locator('void-row[data-server]')).toHaveCount(2);
    await shot(page, 'connect-local-found', 'dark');
    await page.locator('void-row[data-server="ollama"]').click();
    await screenIs(page, 'ready');
    expect(flow.providers[0].body).toEqual({
      name: 'local-model',
      kind: 'openai_compatible',
      model: 'llama3.1',
      base_url: 'http://host.docker.internal:11434/v1',
    });
    expect((await names(page)).filter((c) => c === 'local_scan_llm_servers')).toHaveLength(1);
  });

  test('proxy path: a failed download opens the network screen by itself, Try again retries', async ({ page }) => {
    const flow = newFlow();
    await setup(page, flow, { initFailures: 1 });
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'fix-network');
    await expect(page.locator('[data-wizard-network-error]')).toContainText('x509');
    await expect(page.locator('[data-wizard-network-title]')).toHaveText('WorkFort can’t reach the internet');
    await expect(page.locator('[data-wizard-network-text]')).toContainText('could not download');
    await shot(page, 'fix-network', 'dark');

    await page.locator('void-input[name="proxy"]').first().locator('input').fill('http://proxy.example:3128');
    await page.locator('void-input[name="user"]').first().locator('input').fill('kaz');
    await page.locator('void-input[name="password"]').first().locator('input').fill('hunter2-secret');
    await page.locator('form[novalidate]:has(h1:text("reach the internet")) void-button[type="submit"]').click();
    await screenIs(page, 'provider');
    const apply = (await calls(page)).find((c) => c.cmd === 'local_apply_network_config');
    expect(apply?.args.config).toMatchObject({
      http_proxy: 'http://proxy.example:3128',
      proxy_username: 'kaz',
      proxy_password: 'hunter2-secret',
    });
    expect((await names(page)).filter((c) => c === 'local_init')).toHaveLength(2);
    // The password is not left in the page.
    await expect(page.locator('void-input[name="password"]').first().locator('input')).toHaveValue('');
  });

  test('quiet Proxy settings: Save returns to the same screen, nothing lost', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await screenIs(page, 'connect-key');
    await page.locator('[data-wizard-key] input').fill(KEY);
    // The status beside the button changes when setup is done, which moves the button.
    await expect(wizard(page)).toHaveAttribute('data-stack', 'ready');
    await page.locator('footer .wizard__proxy-btn').click();
    await screenIs(page, 'proxy');
    await shot(page, 'proxy', 'dark');
    await page.locator('form:has(h1:text("Proxy settings")) void-input[name="proxy"] input').fill('http://proxy.example:3128');
    await page.locator('form:has(h1:text("Proxy settings")) void-button[type="submit"]').click();
    await screenIs(page, 'connect-key');
    await expect(page.locator('[data-wizard-key] input')).toHaveValue(KEY);
    expect((await calls(page)).filter((c) => c.cmd === 'local_apply_network_config')).toHaveLength(1);
  });

  test('no container engine: one clear screen, Try again checks again', async ({ page }) => {
    await setup(page, newFlow(), { engine: false });
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'fix-engine');
    await expect(page.locator('[data-wizard-blocker]')).toContainText('Install Docker Desktop');
    await shot(page, 'fix-engine', 'dark');
    await page.locator('[data-wizard-retry]').click();
    await expect.poll(async () => (await names(page)).filter((c) => c === 'local_preflight').length).toBe(2);
  });

  test('the first agent failing shows the error with a retry and a way to open #general', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.keyboard.press('Enter');
    await screenIs(page, 'ready');
    await page.evaluate(() => {
      const w = window as any;
      const { commands } = w.__host;
      let failed = false;
      w.__host.commands = new Proxy({}, {
        get: (_, cmd: string) => (args: any) => {
          if (cmd === 'local_bootstrap_onboarding_agent' && !failed) {
            failed = true;
            throw 'hive is not answering';
          }
          return commands[cmd](args);
        },
      });
    });
    await page.locator('[data-wizard-open]').click();
    await expect(page.locator('[data-wizard-open-error]')).toContainText('hive is not answering');
    await expect(page.locator('[data-wizard-open-anyway]')).toBeVisible();
    await page.locator('[data-wizard-open]').click();
    await expect.poll(() => page.url()).toContain('/forts/local/chat');
  });

  test('skip for now finishes setup and opens WorkFort without the agent', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('[data-wizard-skip]').click();
    await screenIs(page, 'ready');
    await page.locator('[data-wizard-open]').click();
    await expect.poll(() => page.url()).toContain('/forts/local');
    expect(await names(page)).not.toContain('local_bootstrap_onboarding_agent');
  });

  test('finishing setup, then reloading: no wizard, the local fort opens', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('[data-wizard-skip]').click();
    await screenIs(page, 'ready');
    await page.locator('[data-wizard-open]').click();
    await expect.poll(() => page.url()).toContain('/forts/local');
    await page.goto('/');
    await expect.poll(() => page.url()).toContain('/forts/local');
    await expect(wizard(page)).toHaveCount(0);
  });

  test('an unreachable OpenAI opens the network screen, Try again tests it again', async ({ page }) => {
    const flow = newFlow();
    flow.testResult = 'unreachable';
    await setup(page, flow);
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.keyboard.press('Enter');
    await screenIs(page, 'fix-network');
    await expect(page.locator('[data-wizard-network-title]')).toHaveText('WorkFort can’t reach OpenAI');
    await expect(page.locator('[data-wizard-network-text]')).toHaveText('If this computer uses a proxy, enter it here.');
    flow.testResult = 'ok';
    await page.getByRole('button', { name: 'Try again' }).click();
    await screenIs(page, 'ready');
    expect(flow.tests).toHaveLength(2);
    await noSecretLeft(page);
  });

  test('a model the key cannot use shows one extra Model field', async ({ page }) => {
    const flow = newFlow();
    flow.testResult = 'model_not_found';
    await setup(page, flow);
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await expect(page.locator('[data-wizard-model]')).toHaveCount(0);
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.keyboard.press('Enter');
    await screenIs(page, 'connect-key');
    await expect(page.locator('[data-wizard-model] input')).toHaveValue('m');
    flow.testResult = 'ok';
    await page.locator('[data-wizard-model] input').fill('gpt-other');
    await page.keyboard.press('Enter');
    await screenIs(page, 'ready');
    expect(flow.providers[0].body.model).toBe('gpt-other');
  });

  test('closing and reopening resumes at the provider list, without secrets', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.reload();
    await screenIs(page, 'provider');
    await expect.poll(() => names(page)).toContain('local_preflight');
    await expect(page.locator('[data-wizard-key] input')).toHaveValue('');
    await noSecretLeft(page);
  });
});

/** The page holds no secret of the sign-in once it is over: storage, URL, saved state. */
async function noSignInSecretLeft(page: Page) {
  const stored = await page.evaluate(() =>
    JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href + JSON.stringify((window as any).__wz.state),
  );
  for (const secret of [LINK, 'LINK-SECRET-31', USER_CODE, ANSWER]) expect(stored).not.toContain(secret);
  expect(JSON.stringify(await calls(page))).not.toContain(ANSWER);
}

test.describe('onboarding wizard, the first choices', () => {
  test('Run Locally goes straight to Secure Start: no choice, no dead button', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await screenIs(page, 'welcome');
    const welcome = page.locator('void-deck-item[name="welcome"]');
    await expect(welcome.locator('h1')).toHaveText('Welcome to WorkFort');
    await expect(welcome.locator('p')).toHaveText('Choose how you want to get started.');
    await expect(welcome.locator('void-button')).toHaveText(['Run Locally', 'New or Existing Fort']);
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'provider');
    await expect.poll(() => names(page)).toContain('local_init');
    await expect(page.locator('[data-wizard-quick-start]')).toBeHidden();
    await back(page);
    await screenIs(page, 'welcome');
  });

  test('New or Existing Fort: Back, the Cloud page, and signing in to an existing Fort', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-fort]').click();
    await screenIs(page, 'fort-choice');
    const screen = page.locator('void-deck-item[name="fort-choice"]');
    await expect(screen.locator('h1')).toHaveText('New or Existing Fort');
    await expect(screen.locator('p')).toHaveText('Create a hosted Fort or connect to one you already have.');
    await expect(screen.locator('void-row-text > *')).toHaveText([
      'Create a WorkFort Cloud Fort',
      'Set up a hosted Fort on workfort.app.',
      'Sign in to an Existing Fort',
      'Connect to a WorkFort Cloud or self-hosted Fort by address.',
    ]);
    await back(page);
    await screenIs(page, 'welcome');

    await page.locator('[data-wizard-fort]').click();
    await page.locator('[data-wizard-cloud-create]').click();
    const opened = () =>
      page.evaluate(() =>
        (window as any).__host.calls.filter((c: any) => c.cmd === 'open_external_url').map((c: any) => c.args),
      );
    await expect.poll(opened).toEqual([{ url: CLOUD_URL }]);
    await screenIs(page, 'fort-choice');

    await page.locator('[data-wizard-existing-fort]').click();
    await expect.poll(() => page.url()).toContain('/forts/default');
    expect(await ran(page)).toEqual([]);
  });

  test('a choice is one real button over its whole row: pointer, hover, focus ring and keys', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    const open = async () => {
      await page.locator('[data-wizard-fort]').click();
      await screenIs(page, 'fort-choice');
    };
    await open();
    const row = page.locator('[data-wizard-cloud-create]');
    const button = row.getByRole('button', { name: 'Create a WorkFort Cloud Fort' });
    const opened = () =>
      page.evaluate(() => (window as any).__host.calls.filter((c: any) => c.cmd === 'open_external_url').length);
    const background = () => row.evaluate((e) => getComputedStyle(e).backgroundColor);

    await expect(row).toHaveCSS('cursor', 'pointer');
    await page.mouse.move(0, 0);
    const rest = await background();
    // The far corner, past the text and the chevron.
    const box = (await row.boundingBox())!;
    await row.hover({ position: { x: box.width - 3, y: box.height - 3 } });
    await expect.poll(background).not.toBe(rest);
    await row.click({ position: { x: box.width - 3, y: box.height - 3 } });
    await expect.poll(opened).toBe(1);

    await button.focus();
    await page.keyboard.press('Enter');
    await expect.poll(opened).toBe(2);
    await page.keyboard.press('Space');
    await expect.poll(opened).toBe(3);
    expect(await button.evaluate((e) => getComputedStyle(e, '::after').outlineStyle)).toBe('solid');
  });

  test('moving between screens: both share one place, the page does not grow or jump', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await screenIs(page, 'welcome');
    // Long enough to measure in the middle of a transition.
    await page.addStyleTag({ content: '.wizard void-deck { --void-duration-stage: 30s; }' });
    const layout = () =>
      page.evaluate(() => {
        const box = (e: Element) => {
          const r = e.getBoundingClientRect();
          return { top: r.top, height: r.height };
        };
        const root = document.querySelector('[data-onboarding-wizard]')!;
        return {
          page: {
            scrollHeight: root.scrollHeight,
            clientWidth: root.clientWidth,
            deck: box(root.querySelector('void-deck')!),
            footer: box(root.querySelector('.wizard__status')!),
          },
          moving: [...root.querySelectorAll('void-deck-item[motion]')].map((e) => ({
            name: e.getAttribute('name'),
            motion: e.getAttribute('motion'),
            ...box(e),
          })),
        };
      });
    const rest = await layout();
    expect(rest.moving).toEqual([]);

    const during = async (motions: Record<string, string>) => {
      await expect(page.locator('void-deck-item[motion]')).toHaveCount(2);
      const now = await layout();
      expect(Object.fromEntries(now.moving.map((i) => [i.name, i.motion]))).toEqual(motions);
      expect(now.moving[0].top).toBe(now.moving[1].top);
      expect(now.moving[0].height).toBe(now.moving[1].height);
      expect(now.page).toEqual(rest.page);
    };
    await page.locator('[data-wizard-fort]').click();
    await during({ welcome: 'leave-forward', 'fort-choice': 'enter-forward' });
    await back(page);
    await during({ welcome: 'enter-backward', 'fort-choice': 'leave-backward' });
  });

  test('Run Locally with Quick Start: Secure Start runs the container setup', async ({ page }) => {
    await setup(page, newFlow());
    await withQuickStart(page);
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'local-choice');
    const screen = page.locator('void-deck-item[name="local-choice"]');
    await expect(screen.locator('h1')).toHaveText('Run Locally');
    await expect(screen.locator('p')).toHaveText('Choose how to run WorkFort on this computer.');
    await expect(screen.locator('void-row-text > *')).toHaveText([
      /^\s*Secure Start\s*Recommended\s*$/,
      "Runs in Podman or Docker so AI agents can't access files on your computer.",
      'Quick Start',
      'Runs directly on this computer without containers.',
    ]);
    await back(page);
    await screenIs(page, 'welcome');
    await page.locator('[data-wizard-run-locally]').click();
    expect(await ran(page)).toEqual([]);
    await page.locator('[data-wizard-secure-start]').click();
    await screenIs(page, 'provider');
    await expect.poll(() => names(page)).toContain('local_init');
    await back(page);
    await screenIs(page, 'local-choice');
  });

  test('Quick Start asks first: Escape stays, Use Secure Start, Continue with Quick Start', async ({ page }) => {
    await setup(page, newFlow());
    await withQuickStart(page);
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('[data-wizard-quick-start]').click();
    const dialog = quickDialog(page);
    await expect(dialog.locator('void-dialog-title')).toHaveText('Use Secure Start instead?');
    await expect(dialog.locator('void-dialog-description')).toHaveText(
      "Running in Podman or Docker keeps AI agents isolated so they can't access files on your computer. We recommend Secure Start for everyday use.",
    );
    await expect(page.locator('[data-quick-start-continue]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-quick-start-continue]')).toBeHidden();
    await screenIs(page, 'local-choice');
    expect(await ran(page)).toEqual([]);

    await page.locator('[data-wizard-quick-start]').click();
    await page.locator('[data-quick-start-continue]').click();
    await expect(page.locator('[data-quick-start-continue]')).toBeHidden();
    await expect.poll(() => ran(page)).toEqual(['quick_start']);

    await page.locator('[data-wizard-quick-start]').click();
    await page.locator('[data-quick-start-secure]').click();
    await expect(page.locator('[data-quick-start-secure]')).toBeHidden();
    await screenIs(page, 'provider');
    await expect.poll(() => names(page)).toContain('local_init');
    expect((await ran(page)).filter((c) => c === 'quick_start')).toHaveLength(1);
  });
});

/** The keeper's side: connected once the answer arrived. */
function keeperAccepts(hive: HiveFake) {
  hive.onSealed = (h) => {
    h.snap = { state: 'connected', connected: true, updated_at: '2026-12-01T10:09:00Z' };
  };
}

test.describe('onboarding wizard, subscription or API key', () => {
  async function toList(page: Page, hive: HiveFake) {
    await setup(page, newFlow(), { hive });
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'provider');
  }

  test('one row per provider, in order', async ({ page }) => {
    await toList(page, newHive());
    const rows = page.locator('void-row[data-provider]');
    await expect(rows.locator('void-row-text > button')).toHaveText([
      'OpenAI',
      'Antigravity',
      'Claude',
      'GitHub Copilot',
      'Local or compatible model',
    ]);
    await expect(rows.nth(0)).toContainText('Recommended');
    await expect(rows.nth(1)).toContainText('Recommended');
    await expect(page.locator('footer .wizard__proxy-btn')).toBeVisible();
  });

  for (const p of [
    { id: 'openai', account: 'ChatGPT', from: 'OpenAI', screen: 'connect-chatgpt', title: 'OpenAI', placeholder: 'sk-…',
      saved: { name: 'openai', kind: 'openai_compatible', base_url: 'https://api.openai.com/v1' } },
    { id: 'antigravity', account: 'Google', from: 'Google', screen: 'connect-download', title: 'Antigravity', placeholder: 'AIza…',
      saved: { name: 'google', kind: 'openai_compatible', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' } },
    { id: 'claude', account: 'Claude', from: 'Anthropic', screen: 'connect-claude', title: 'Claude', placeholder: 'sk-ant-…',
      saved: { name: 'anthropic', kind: 'anthropic' } },
  ]) {
    test(`${p.id}: asks how to connect, Back returns, and an API key reaches ready`, async ({ page }) => {
      const flow = newFlow();
      await setup(page, flow, { hive: newHive() });
      await page.goto('/');
      await page.locator('[data-wizard-run-locally]').click();
      await page.locator(`void-row[data-provider="${p.id}"]`).click();
      await screenIs(page, 'connect-method');
      const item = page.locator('[name="connect-method"]');
      await expect(item.locator('h1')).toHaveText('How do you want to connect?');
      await expect(item.locator('void-row')).toHaveText([
        `SubscriptionSign in with your ${p.account} account`,
        `API keyPaste a key from ${p.from}`,
      ]);
      await expect(page.locator('footer .wizard__proxy-btn')).toBeVisible();

      const back = page.locator('void-button[aria-label="Back"]');
      await page.locator('void-row[data-method="subscription"]').click();
      await screenIs(page, p.screen);
      await back.click();
      await screenIs(page, 'connect-method');
      await back.click();
      await screenIs(page, 'provider');

      await choose(page, p.id, 'key');
      await screenIs(page, 'connect-key');
      await expect(page.locator('[name="connect-key"] h1')).toHaveText(`Connect ${p.title}`);
      await expect(page.locator('[data-wizard-key] input')).toHaveAttribute('placeholder', p.placeholder);
      await page.locator('[data-wizard-key] input').fill(KEY);
      await page.keyboard.press('Enter');
      await screenIs(page, 'ready');
      expect(flow.providers.map((x) => x.body)).toMatchObject([{ ...p.saved, secret: KEY }]);
      await noSecretLeft(page);
    });
  }

  test('a local model skips the question', async ({ page }) => {
    await toList(page, newHive());
    await page.locator('void-row[data-provider="local"]').click();
    await screenIs(page, 'connect-local');
  });

  test('no keeper: each provider goes straight to its key', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    for (const id of ['openai', 'antigravity', 'claude']) {
      await page.locator(`void-row[data-provider="${id}"]`).click();
      await screenIs(page, 'connect-key');
      await page.locator('void-button[aria-label="Back"]').click();
      await screenIs(page, 'provider');
    }
  });

  test('ChatGPT: signs in through the browser, downloads nothing, and is ready once confirmed', async ({ page }) => {
    const hive = newHive();
    hive.models = [{ id: 'gpt-listed-one' }];
    await toList(page, hive);
    await choose(page, 'openai', 'subscription');
    await screenIs(page, 'connect-chatgpt');
    await page.locator('[data-wizard-chatgpt]').click();
    await screenIs(page, 'sign-in');
    await expect(page.locator('[data-signin-preparing]')).toBeVisible();
    expect(hive.accounts).toEqual([{ name: 'chatgpt', kind: 'openai-chatgpt', keeper: 'auth-keeper' }]);
    expect(hive.starts).toEqual([]);

    hive.snap = { state: 'sign_in_required', connected: false, request: signInRequest({ url: null, user_code: null, needs_input: false }) };
    await expect(page.locator('[data-signin-browser]')).toBeVisible({ timeout: 10_000 });
    const started = (await calls(page)).filter((c) => c.cmd === 'start_provider_sign_in');
    expect(started.map((c) => c.args)).toEqual([{ fort: 'local', provider: 'openai-chatgpt', account: 'chatgpt' }]);

    // Cancelled in the browser: the reason, then once more.
    await page.evaluate(() => (window as any).__wzBrowser({ status: 'cancelled' }));
    await expect(page.locator('[data-signin-failed]')).toContainText('cancelled');
    await page.locator('[data-signin-try-again]').click();
    await expect(page.locator('[data-signin-browser]')).toBeVisible();

    hive.snap = { state: 'waiting_for_receiver', connected: false };
    await page.evaluate(() => (window as any).__wzBrowser({ status: 'delivered' }));
    await expect(page.locator('[data-signin-checking]')).toContainText('Waiting for WorkFort to confirm it.');
    hive.snap = { state: 'connected', connected: true };
    await screenIs(page, 'ready');
    expect(hive.saved).toEqual({ account: 'chatgpt', model: 'gpt-listed-one' });
    expect(await names(page)).not.toContain('local_download_tools');
  });

  test('Antigravity: list to ready, nothing downloaded before the click, no secret kept', async ({ page }) => {
    const hive = newHive();
    keeperAccepts(hive);
    await toList(page, hive);
    await choose(page, 'antigravity', 'subscription');
    await screenIs(page, 'connect-download');
    await expect(page.getByText('WorkFort downloads Antigravity from the official Google release site, about 150 MB.')).toBeVisible();
    await expect(page.locator('[name="connect-download"]').getByText('Every agent using this account can read its sign-in folder.')).toBeVisible();
    expect(await names(page)).not.toContain('local_download_tools');

    await page.locator('[name="connect-download"] [data-wizard-download]').click();
    await screenIs(page, 'sign-in');
    expect((await calls(page)).filter((c) => c.cmd === 'local_download_tools').map((c) => c.args.kind)).toEqual(['antigravity']);
    expect(hive.accounts).toEqual([{ name: 'antigravity', kind: 'agy-acp', keeper: 'login-keeper' }]);
    expect(hive.starts).toEqual(['antigravity']);
    await expect(page.locator('[data-signin-preparing]')).toBeVisible();

    hive.snap = { state: 'sign_in_required', connected: false, start_requested_at: STARTED_AT, request: signInRequest() };
    const link = page.locator('[data-signin-url]');
    await expect(link).toBeVisible({ timeout: 10_000 });
    await expect(link).toHaveAttribute('href', LINK);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(page.locator('[data-signin-user-code]')).toHaveText(USER_CODE);
    await expect(page.getByText('The whole address of the last page also works', { exact: false })).toBeVisible();

    await page.locator('[data-signin-answer] input').fill(`  ${ANSWER}  `);
    await page.keyboard.press('Enter');
    await screenIs(page, 'ready');
    expect(hive.sealed).toHaveLength(1);
    expect(hive.sealed[0].request_id).toBe('req-1');
    // A real age file, which does not contain the answer.
    const raw = Buffer.from(hive.sealed[0].sealed, 'base64').toString('latin1');
    expect(raw.startsWith('age-encryption.org/v1')).toBe(true);
    expect(raw).not.toContain(ANSWER);
    expect(hive.saved).toMatchObject({ account: 'antigravity' });
    await expect(page.locator('[data-signin-answer] input')).toHaveCount(0);
    await noSignInSecretLeft(page);

    await page.locator('[data-wizard-open]').click();
    await expect.poll(() => page.url()).toContain('/forts/local/chat');
    expect(await page.evaluate(() => (window as any).__wz.state)).toMatchObject({ done: true, providerSaved: true });
  });

  test('Claude: list to ready with the first listed model', async ({ page }) => {
    const hive = newHive();
    keeperAccepts(hive);
    hive.models = [{ id: 'claude-opus-hidden', hidden: true }, { id: 'claude-listed-one' }, { id: 'claude-listed-two' }];
    await toList(page, hive);
    await choose(page, 'claude', 'subscription');
    await screenIs(page, 'connect-claude');
    await expect(page.getByText('WorkFort downloads Claude from the official Anthropic release site, about 150 MB.')).toBeVisible();
    await page.locator('[name="connect-claude"] [data-wizard-download]').click();
    await screenIs(page, 'sign-in');
    expect((await calls(page)).filter((c) => c.cmd === 'local_download_tools').map((c) => c.args.kind)).toEqual(['claude']);
    expect(hive.accounts).toEqual([{ name: 'claude', kind: 'claude-acp', keeper: 'login-keeper' }]);
    await expect(page.getByText('The whole address of the last page also works', { exact: false })).toHaveCount(0);

    hive.snap = {
      state: 'sign_in_required',
      connected: false,
      start_requested_at: STARTED_AT,
      request: signInRequest({ account_id: 'claude', user_code: null }),
    };
    await expect(page.locator('[data-signin-url]')).toBeVisible({ timeout: 10_000 });
    await page.locator('[data-signin-answer] input').fill(ANSWER);
    await page.locator('[data-signin-send]').click();
    await screenIs(page, 'ready');
    expect(hive.saved).toEqual({ account: 'claude', model: 'claude-listed-one' });
    await noSignInSecretLeft(page);
  });

  test('GitHub Copilot: a link and a one-time code, then ready by itself; nothing is typed here', async ({ page }) => {
    const hive = newHive();
    hive.models = [{ id: 'copilot-listed-one' }];
    await page.addInitScript(() => {
      const copied: string[] = ((window as any).__copied = []);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void copied.push(t) } });
    });
    await toList(page, hive);
    await page.locator('void-row[data-provider="copilot"]').click();
    await screenIs(page, 'connect-copilot');
    const connect = page.locator('[name="connect-copilot"]');
    await expect(connect.getByRole('heading')).toHaveText('Connect GitHub Copilot');
    await expect(connect.getByText('WorkFort downloads GitHub Copilot from the official GitHub release site, about 150 MB.')).toBeVisible();
    await expect(connect.getByText('Every agent using this account can read its sign-in folder.')).toBeVisible();
    expect(await names(page)).not.toContain('local_download_tools');

    await connect.locator('[data-wizard-download]').click();
    await screenIs(page, 'sign-in');
    expect((await calls(page)).filter((c) => c.cmd === 'local_download_tools').map((c) => c.args.kind)).toEqual(['github_copilot']);
    expect(hive.accounts).toEqual([{ name: 'copilot', kind: 'github-copilot', keeper: 'login-keeper' }]);
    expect(hive.starts).toEqual(['copilot']);

    hive.snap = { state: 'sign_in_required', connected: false, start_requested_at: STARTED_AT, request: deviceRequest() };
    await expect(page.locator('[data-signin-url]')).toHaveAttribute('href', DEVICE_LINK, { timeout: 10_000 });
    await expect(page.locator('[data-signin-user-code]')).toHaveText(DEVICE_CODE);
    await expect(page.locator('[data-signin-waiting]')).toBeVisible();
    await expect(page.locator('[data-signin-answer], [data-signin-send]')).toHaveCount(0);
    await page.locator('[data-signin-copy-code]').click();
    await expect(page.getByText('Code copied.')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__copied)).toEqual([DEVICE_CODE]);

    // The person typed the code on GitHub's page; the keeper has the token.
    hive.snap = { state: 'connected', connected: true };
    await screenIs(page, 'ready');
    expect(hive.saved).toEqual({ account: 'copilot', model: 'copilot-listed-one' });
    expect(hive.sealed).toEqual([]);
    const kept = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage, s: (window as any).__wz.state }));
    expect(kept + JSON.stringify([...savedSettings(page)])).not.toContain(DEVICE_CODE);
  });

  test('GitHub Copilot is not listed when the login keeper does not serve it', async ({ page }) => {
    const hive = newHive();
    hive.kinds = ['claude-acp', 'agy-acp'];
    await toList(page, hive);
    await expect(page.locator('void-row[data-provider="claude"]')).toBeVisible();
    await page.locator('void-row[data-provider="claude"]').click();
    await screenIs(page, 'connect-method');
    await expect(page.locator('void-row[data-method="subscription"]')).toBeVisible();
    await expect(page.locator('void-row[data-provider="copilot"]')).toHaveCount(0);
  });

  test('a connected account skips the sign-in; Back from the sign-in screen returns to the connect screen', async ({ page }) => {
    const hive = newHive();
    hive.accounts = [{ name: 'antigravity', kind: 'agy-acp', keeper: 'login-keeper' }];
    await toList(page, hive);
    await choose(page, 'antigravity', 'subscription');
    await page.locator('[name="connect-download"] [data-wizard-download]').click();
    await screenIs(page, 'sign-in');
    hive.snap = { state: 'sign_in_required', connected: false, start_requested_at: STARTED_AT, request: signInRequest() };
    await expect(page.locator('[data-signin-url]')).toBeVisible({ timeout: 10_000 });
    await page.locator('void-button[aria-label="Back"]').click();
    await screenIs(page, 'connect-download');
    await expect(page.locator('[data-signin-url]')).toHaveCount(0);
    await noSignInSecretLeft(page);
  });
});

test.describe('no wizard', () => {
  test('someone who already has a fort goes to it', async ({ page }) => {
    await setup(page, newFlow(), { forts: ['home'] });
    await page.goto('/');
    await expect.poll(() => page.url()).toContain('/forts/home');
    await expect(wizard(page)).toHaveCount(0);
    expect((await names(page)).filter((c) => c !== 'local_wizard_state_get')).toEqual([]);
  });

  test('a browser never shows it', async ({ page }) => {
    await setup(page, newFlow(), { mode: 'web', forts: [] });
    await page.goto('/');
    await expect(page.getByText('No forts configured.')).toBeVisible();
    await expect(wizard(page)).toHaveCount(0);
  });
});

for (const theme of ['dark', 'light'] as const) {
  test(`review screenshots, ${theme}`, async ({ page }) => {
    test.skip(!SHOTS, 'set ONBOARDING_SCREENSHOTS=<dir>');
    const flow = newFlow();
    const servers = [
      { kind: 'ollama', port: 11434, models: ['llama3.1', 'qwen3', 'phi4'], base_url: 'http://host.docker.internal:11434', openai_base_url: 'http://host.docker.internal:11434/v1' },
      { kind: 'llama_cpp', port: 8080, models: ['gguf'], base_url: 'http://host.docker.internal:8080', openai_base_url: 'http://host.docker.internal:8080/v1' },
    ];
    await setup(page, flow, { theme, servers, initFailures: 1 });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await screenIs(page, 'welcome');
    await shot(page, 'welcome', theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'welcome', theme, true);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.locator('[data-wizard-run-locally]').click();
    // The first start fails to download: the network screen opens by itself.
    await screenIs(page, 'fix-network');
    await shot(page, 'fix-network', theme);
    await page.locator('form:has(h1:text("reach the internet")) void-button[type="submit"]').click();
    await screenIs(page, 'provider');
    await expect.poll(async () => (await page.evaluate(() => (window as any).__wz.initialized))).toBe(true);
    await shot(page, 'provider-no-keeper', theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'provider-no-keeper', theme, true);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.locator('footer .wizard__proxy-btn').click();
    await screenIs(page, 'proxy');
    await shot(page, 'proxy', theme);
    await page.locator('void-button[aria-label="Back"]').click();
    await screenIs(page, 'provider');

    await page.locator('void-row[data-provider="openai"]').click();
    await screenIs(page, 'connect-key');
    await shot(page, 'connect-key', theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'connect-key', theme, true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('void-button[aria-label="Back"]').click();

    await page.locator('void-row[data-provider="local"]').click();
    await screenIs(page, 'connect-local');
    await shot(page, 'connect-local', theme);
    await page.locator('[data-wizard-scan]').click();
    await screenIs(page, 'connect-local-found');
    await shot(page, 'connect-local-found', theme);

    // A slow provider test shows the progress screen.
    await page.route(
      (u) => u.pathname.endsWith('/test'),
      async (r) => {
        await page.waitForTimeout(2500);
        await r.fulfill({ json: { result: 'ok', model: 'llama3.1', duration_ms: 2500 } });
      },
    );
    await page.locator('void-row[data-server="ollama"]').click();
    await screenIs(page, 'starting');
    await page.locator('void-collapsible-trigger').click();
    await shot(page, 'starting', theme);
    await screenIs(page, 'ready');
    await shot(page, 'ready', theme);
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`review screenshots, ${theme}: the first choices`, async ({ page }) => {
    test.skip(!SHOTS, 'set ONBOARDING_SCREENSHOTS=<dir>');
    await setup(page, newFlow(), { theme });
    await withQuickStart(page);
    const both = async (name: string) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await shot(page, name, theme, true);
      await page.setViewportSize({ width: 1280, height: 800 });
      await shot(page, name, theme);
    };
    await page.goto('/');
    await screenIs(page, 'welcome');
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'local-choice');
    await both('local-choice');
    await page.locator('[data-wizard-quick-start]').click();
    await expect(page.locator('[data-quick-start-secure]')).toBeVisible();
    await both('quick-start-confirm');
    await page.keyboard.press('Escape');
    await back(page);
    await page.locator('[data-wizard-fort]').click();
    await screenIs(page, 'fort-choice');
    await both('fort-choice');
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`review screenshots, ${theme}: no container engine`, async ({ page }) => {
    test.skip(!SHOTS, 'set ONBOARDING_SCREENSHOTS=<dir>');
    await setup(page, newFlow(), { theme, engine: false });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'fix-engine');
    await shot(page, 'fix-engine', theme);
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`review screenshots, ${theme}: how to connect and sign in`, async ({ page }) => {
    test.skip(!SHOTS, 'set ONBOARDING_SCREENSHOTS=<dir>');
    test.setTimeout(120_000);
    const hive = newHive();
    hive.models = [{ id: 'claude-listed-one' }];
    await page.clock.install({ time: STARTED });
    await setup(page, newFlow(), { theme, hive });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await screenIs(page, 'provider');
    await shot(page, 'provider', theme);
    const back = page.locator('void-button[aria-label="Back"]');
    for (const [id, screen] of [['openai', 'connect-chatgpt'], ['claude', 'connect-claude'], ['antigravity', 'connect-download']]) {
      await page.locator(`void-row[data-provider="${id}"]`).click();
      await screenIs(page, 'connect-method');
      await shot(page, `connect-method-${id}`, theme);
      if (id === 'openai') {
        await page.setViewportSize({ width: 390, height: 844 });
        await shot(page, `connect-method-${id}`, theme, true);
        await page.setViewportSize({ width: 1280, height: 800 });
      }
      await page.locator('void-row[data-method="key"]').click();
      await screenIs(page, 'connect-key');
      await shot(page, `connect-key-${id}`, theme);
      await back.click();
      await page.locator('void-row[data-method="subscription"]').click();
      await screenIs(page, screen);
      await shot(page, screen, theme);
      if (id === 'antigravity') break;
      if (id === 'openai') {
        hive.snap = { state: 'sign_in_required', connected: false, request: signInRequest({ url: null, user_code: null }) };
        await page.locator('[data-wizard-chatgpt]').click();
        await expect(page.locator('[data-signin-browser]')).toBeVisible();
        await shot(page, 'sign-in-chatgpt', theme);
        await back.click();
        await screenIs(page, screen);
        hive.snap = { state: 'sign_in_required', connected: false };
      }
      await back.click();
      await screenIs(page, 'connect-method');
      await back.click();
      await screenIs(page, 'provider');
    }

    const waitFor = async (selector: string) => expect(page.locator(selector)).toBeVisible({ timeout: 15_000 });
    const poll = () => page.clock.fastForward(3500);
    await page.locator('[name="connect-download"] [data-wizard-download]').click();
    await screenIs(page, 'sign-in');
    await waitFor('[data-signin-preparing]');
    await shot(page, 'sign-in-preparing', theme);

    await page.clock.fastForward(61_000);
    await waitFor('[data-signin-slow]');
    await shot(page, 'sign-in-slow', theme);

    hive.snap = { state: 'sign_in_required', connected: false, start_requested_at: STARTED_AT, request: signInRequest() };
    await poll();
    await waitFor('[data-signin-url]');
    await shot(page, 'sign-in-link', theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'sign-in-link', theme, true);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.locator('[data-signin-answer] input').fill('typed-code');
    await page.locator('[data-signin-send]').click();
    await waitFor('[data-signin-checking]');
    // The link and the code are used up once the code is sent.
    await expect(page.locator('[data-signin-url], [data-signin-copy-link], [data-signin-user-code], [data-signin-copy-code]')).toHaveCount(0);
    await shot(page, 'sign-in-checking', theme);
    await page.clock.fastForward(3 * 60_000 + 5000);
    await waitFor('[data-signin-try-again]');
    await expect(page.locator('[data-signin-checking]')).toContainText('taking longer than usual');
    await shot(page, 'sign-in-checking-slow', theme);

    hive.snap = { state: 'sign_in_required', connected: false, start_requested_at: STARTED_AT, request: signInRequest({ request_id: 'req-2', user_code: 'NEW-CODE-1' }) };
    await poll();
    await waitFor('[data-signin-new-link]');
    await shot(page, 'sign-in-new-link', theme);

    hive.snap = { state: 'failed', connected: false, reason: 'the code was not accepted', updated_at: '2026-12-01T10:01:00Z' };
    await poll();
    await waitFor('[data-signin-failed]');
    await shot(page, 'sign-in-failed', theme);

    hive.snap = { state: 'failed', connected: true, reason: 'the code was not accepted', updated_at: '2026-12-01T10:02:00Z' };
    await poll();
    await waitFor('[data-signin-still-works]');
    await shot(page, 'sign-in-still-works', theme);

    // Try again, and let that start run out.
    hive.snap = { state: 'failed', connected: false, reason: 'the code was not accepted', updated_at: '2026-12-01T10:03:00Z', start_requested_at: STARTED_AT };
    await page.locator('[data-signin-try-again]').click();
    await waitFor('[data-signin-preparing]');
    await page.clock.fastForward(5 * 60_000 + 5000);
    await waitFor('[data-signin-expired]');
    await shot(page, 'sign-in-expired', theme);

    // The model cannot be saved: the reason and Try again, no new sign-in.
    hive.failProfile = true;
    hive.snap = { state: 'connected', connected: true, updated_at: '2026-12-01T10:03:00Z' };
    await page.locator('[data-signin-try-again]').click();
    await waitFor('[data-signin-finish-error]');
    await shot(page, 'sign-in-model-error', theme);
    hive.failProfile = false;
    await page.locator('[data-signin-retry-finish]').click();
    await screenIs(page, 'ready');
    await shot(page, 'ready-sign-in', theme);
  });

  test(`review screenshots, ${theme}: GitHub Copilot`, async ({ page }) => {
    test.skip(!SHOTS, 'set ONBOARDING_SCREENSHOTS=<dir>');
    const hive = newHive();
    await page.clock.install({ time: STARTED });
    await setup(page, newFlow(), { theme, hive });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await page.locator('[data-wizard-run-locally]').click();
    await page.locator('void-row[data-provider="copilot"]').click();
    await screenIs(page, 'connect-copilot');
    await shot(page, 'connect-copilot', theme);
    await page.locator('[name="connect-copilot"] [data-wizard-download]').click();
    await screenIs(page, 'sign-in');
    hive.snap = { state: 'sign_in_required', connected: false, start_requested_at: STARTED_AT, request: deviceRequest() };
    await page.clock.fastForward(3500);
    await expect(page.locator('[data-signin-waiting]')).toBeVisible({ timeout: 15_000 });
    await shot(page, 'sign-in-copilot', theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'sign-in-copilot', theme, true);
  });
}
