// SPDX-License-Identifier: Apache-2.0
/**
 * The Local WorkFort onboarding wizard (part 1) in a real browser, with the
 * Tauri commands and Flow replaced by fakes: the OpenAI path, a found local
 * server, the proxy path, resume, and "already has a fort, no wizard".
 * Set `ONBOARDING_SCREENSHOTS=<dir>` to also save a screenshot of every screen.
 */
import { expect, test, type Page } from '@playwright/test';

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
  mode?: 'tauri' | 'web';
  forts?: string[];
  /** How many times `local_init` fails with a connection error first. */
  initFailures?: number;
  engine?: boolean;
  servers?: unknown[];
  theme?: 'dark' | 'light';
}

/** Tauri v2 IPC with the Local WorkFort commands the wizard calls; everything on `window.__wz`. */
function installTauriMock(opts: { initFailures: number; engine: boolean; servers: unknown[] }): void {
  const w = window as any;
  const nativeFetch = window.fetch.bind(window);
  let next = 1;
  const callbacks = new Map<number, (data: unknown) => unknown>();
  const listeners = new Map<string, { eventId: number; handler: number }[]>();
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
  w.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback(cb: (data: unknown) => unknown) {
      const id = next++;
      callbacks.set(id, cb);
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    convertFileSrc: (path: string) => path,
    async invoke(cmd: string, args: any) {
      if (cmd.startsWith('local_')) wz.calls.push({ cmd, args });
      switch (cmd) {
        case 'plugin:event|listen': {
          const eventId = next++;
          const list = listeners.get(args.event) ?? [];
          list.push({ eventId, handler: args.handler });
          listeners.set(args.event, list);
          return eventId;
        }
        case 'plugin:event|unlisten':
          return null;
        case 'get_ws_proxy_port':
          return 0;
        case 'get_media_proxy':
          return { port: 9, secret: 'test' };
        case 'check_oidc_session':
          return { authenticated: true, identity: { role: 'admin' } };
        case 'get_oidc_session':
          return null;
        case 'proxy_http': {
          const res = await nativeFetch(args.path + (args.query ? `?${args.query}` : ''), {
            method: args.method,
            body: args.body,
            headers: args.contentType ? { 'content-type': args.contentType } : {},
          });
          return { status: res.status, content_type: res.headers.get('content-type') ?? '', body: await res.text() };
        }
        case 'local_wizard_state_get':
          return wz.state;
        case 'local_wizard_state_set':
          wz.state = args.state;
          localStorage.setItem('__wz_state', JSON.stringify(args.state));
          return null;
        case 'local_preflight':
          return report();
        case 'local_init': {
          for (const l of listeners.get('local://boot-progress') ?? []) {
            callbacks.get(l.handler)?.({
              event: 'local://boot-progress',
              id: l.eventId,
              payload: { step: 'pull', status: 'running', message: 'Pulling images' },
            });
          }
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
    },
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

interface Flow {
  providers: { id: string; body: any }[];
  tests: string[];
  testResult: string;
}

async function setup(page: Page, flow: Flow, opts: Options = {}) {
  const mode = opts.mode ?? 'tauri';
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), opts.theme ?? 'dark');
  if (mode === 'tauri') {
    await page.addInitScript(installTauriMock, {
      initFailures: opts.initFailures ?? 0,
      engine: opts.engine ?? true,
      servers: opts.servers ?? [],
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
    (u) => u.pathname.startsWith('/forts/') && u.pathname.includes('/api/') && !u.pathname.includes('/flow/'),
    async (r) => {
      const path = new URL(r.request().url()).pathname.replace(/^\/forts\/[^/]+\/api/, '');
      if (path === '/services') return r.fulfill({ json: { fort: 'x', services: [], conflicts: [] } });
      if (path === '/session') return r.fulfill({ json: { authenticated: true, role: 'admin' } });
      if (path === '/theme') return r.fulfill({ status: 204 });
      return r.fulfill({ status: 404, body: 'not found' });
    },
  );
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

const newFlow = (): Flow => ({ providers: [], tests: [], testResult: 'ok' });
const wizard = (page: Page) => page.locator('[data-onboarding-wizard]');
const screenIs = (page: Page, name: string) => expect(wizard(page)).toHaveAttribute('data-screen', name);
const calls = (page: Page) => page.evaluate(() => (window as any).__wz.calls as { cmd: string; args: any }[]);
const names = async (page: Page) => (await calls(page)).map((c) => c.cmd);

/** Saves a review screenshot (resting state: no focus ring). */
async function shot(page: Page, name: string, theme: string, narrow = false) {
  if (!SHOTS || !test.info().title.startsWith('review screenshots')) return;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}/${name}-${theme}${narrow ? '-narrow' : ''}.png` });
}

async function noSecretLeft(page: Page) {
  const stored = await page.evaluate(() =>
    JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href + JSON.stringify((window as any).__wz.state),
  );
  expect(stored).not.toContain(KEY);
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
    await expect(page.locator('[data-wizard-start]')).toBeVisible();
    // Nothing but the saved-state read has run, and nothing was scanned.
    await page.waitForTimeout(300);
    expect(await names(page)).toEqual(['local_wizard_state_get', 'local_wizard_state_get']);
    await shot(page, 'welcome', 'dark');

    await page.locator('[data-wizard-start]').click();
    await screenIs(page, 'provider');
    await expect.poll(() => names(page)).toEqual(
      expect.arrayContaining(['local_preflight', 'local_init']),
    );
    expect(await names(page)).not.toContain('local_scan_llm_servers');
    await shot(page, 'provider', 'dark');
    // The list holds what part 1 can connect; no sign-in rows.
    await expect(page.locator('void-row[data-provider]')).toHaveCount(3);
    await expect(page.getByText('Antigravity')).toHaveCount(0);
    await expect(page.getByText('GitHub Copilot')).toHaveCount(0);

    // Choosing a row goes straight on, with no extra click.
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
    await page.locator('[data-wizard-start]').click();
    await page.locator('void-row[data-provider="anthropic"]').click();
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
    await page.locator('[data-wizard-start]').click();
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
    await page.locator('[data-wizard-start]').click();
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
    await page.locator('[data-wizard-start]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await screenIs(page, 'connect-key');
    await page.locator('[data-wizard-key] input').fill(KEY);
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
    await page.locator('[data-wizard-start]').click();
    await screenIs(page, 'fix-engine');
    await expect(page.locator('[data-wizard-blocker]')).toContainText('Install Docker Desktop');
    await shot(page, 'fix-engine', 'dark');
    await page.locator('[data-wizard-retry]').click();
    await expect.poll(async () => (await names(page)).filter((c) => c === 'local_preflight').length).toBe(2);
  });

  test('the first agent failing shows the error with a retry and a way to open #general', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-start]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.keyboard.press('Enter');
    await screenIs(page, 'ready');
    await page.evaluate(() => {
      const w = window as any;
      const invoke = w.__TAURI_INTERNALS__.invoke;
      let failed = false;
      w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
        if (cmd === 'local_bootstrap_onboarding_agent' && !failed) {
          failed = true;
          throw 'hive is not answering';
        }
        return invoke(cmd, args);
      };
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
    await page.locator('[data-wizard-start]').click();
    await page.locator('[data-wizard-skip]').click();
    await screenIs(page, 'ready');
    await page.locator('[data-wizard-open]').click();
    await expect.poll(() => page.url()).toContain('/forts/local');
    expect(await names(page)).not.toContain('local_bootstrap_onboarding_agent');
  });

  test('finishing setup, then reloading: no wizard, the local fort opens', async ({ page }) => {
    await setup(page, newFlow());
    await page.goto('/');
    await page.locator('[data-wizard-start]').click();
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
    await page.locator('[data-wizard-start]').click();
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
    await page.locator('[data-wizard-start]').click();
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
    await page.locator('[data-wizard-start]').click();
    await page.locator('void-row[data-provider="openai"]').click();
    await page.locator('[data-wizard-key] input').fill(KEY);
    await page.reload();
    await screenIs(page, 'provider');
    await expect.poll(() => names(page)).toContain('local_preflight');
    await expect(page.locator('[data-wizard-key] input')).toHaveValue('');
    await noSecretLeft(page);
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

    await page.locator('[data-wizard-start]').click();
    // The first start fails to download: the network screen opens by itself.
    await screenIs(page, 'fix-network');
    await shot(page, 'fix-network', theme);
    await page.locator('form:has(h1:text("reach the internet")) void-button[type="submit"]').click();
    await screenIs(page, 'provider');
    await expect.poll(async () => (await page.evaluate(() => (window as any).__wz.initialized))).toBe(true);
    await shot(page, 'provider', theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'provider', theme, true);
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
  test(`review screenshots, ${theme}: no container engine`, async ({ page }) => {
    test.skip(!SHOTS, 'set ONBOARDING_SCREENSHOTS=<dir>');
    await setup(page, newFlow(), { theme, engine: false });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await page.locator('[data-wizard-start]').click();
    await screenIs(page, 'fix-engine');
    await shot(page, 'fix-engine', theme);
  });
}
