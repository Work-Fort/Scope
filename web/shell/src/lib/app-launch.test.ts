import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLaunchError, checkedLaunchUrl, launchApp, launchService } from './app-launch';

const DOMAIN = 'martianmoose.games';
const PAGE = '/.well-known/workfort/app-launch/';
const TICKET = 'aB3_-xY9';
const URL_OK = `https://k7q2m9.${DOMAIN}${PAGE}#${TICKET}`;
const BUILD = { projectId: 'prj_1', appId: 'app_1', digest: 'a'.repeat(64) };

describe('checkedLaunchUrl', () => {
  it('takes one label under the app domain on https, and keeps the fragment', () => {
    expect(checkedLaunchUrl(URL_OK, DOMAIN)).toBe(URL_OK);
    expect(checkedLaunchUrl(`https://a.apps.fort.example:8443/#${TICKET}`, 'apps.fort.example')).toBe(
      `https://a.apps.fort.example:8443/#${TICKET}`,
    );
  });

  it.each([
    ['http', `http://k7q2m9.${DOMAIN}/#t`],
    ['another scheme', `javascript://k7q2m9.${DOMAIN}/#t`],
    ['a look-alike ending', `https://evil-${DOMAIN}/#t`],
    ['the domain as a prefix', `https://${DOMAIN}.evil.com/#t`],
    ['the domain itself', `https://${DOMAIN}/#t`],
    ['two labels', `https://a.b.${DOMAIN}/#t`],
    ['an empty label', `https://.${DOMAIN}/#t`],
    ['a trailing dot', `https://a.${DOMAIN}./#t`],
    ['a user name', `https://me@a.${DOMAIN}/#t`],
    ['a password', `https://:pw@a.${DOMAIN}/#t`],
    ['the domain as a user name', `https://a.${DOMAIN}@evil.com/#t`],
    ['a backslash host', `https://evil.com\\a.${DOMAIN}/#t`],
    ['no ticket', `https://a.${DOMAIN}/`],
    ['an empty ticket', `https://a.${DOMAIN}/#`],
    ['no URL', 'k7q2m9'],
    ['nothing', ''],
  ])('refuses %s', (_, url) => {
    expect(checkedLaunchUrl(url, DOMAIN)).toBeNull();
  });

  it.each(['', 'games', '.games', 'martianmoose.games.', '*.games', 'Martianmoose.games', 'a.games:443'])(
    'refuses the app domain %j',
    (domain) => {
      expect(checkedLaunchUrl(`https://a.${domain}/#t`, domain)).toBeNull();
    },
  );

  it('takes http only under localhost on the port Scope chose', () => {
    const local = 'http://k7q2m9.localhost:4810/#t';
    expect(checkedLaunchUrl(local, 'localhost', 4810)).toBe(local);
    expect(checkedLaunchUrl(local, 'localhost', 4811)).toBeNull();
    expect(checkedLaunchUrl(local, 'localhost')).toBeNull();
    expect(checkedLaunchUrl('http://k7q2m9.localhost/#t', 'localhost', 4810)).toBeNull();
    expect(checkedLaunchUrl('http://localhost:4810/#t', 'localhost', 4810)).toBeNull();
    expect(checkedLaunchUrl('https://k7q2m9.localhost:4810/#t', 'localhost', 4810)).toBeNull();
    expect(checkedLaunchUrl(`http://k7q2m9.${DOMAIN}:4810/#t`, DOMAIN, 4810)).toBeNull();
  });
});

describe('launchApp', () => {
  /** What happened, in order. */
  let log: string[];
  let tab: { closed: boolean; opener: unknown; document: Document; close: () => void };
  let answer: () => Response | Promise<Response>;
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
    log.push('ask');
    return answer();
  });
  const open = vi.fn((_url?: string, _target?: string): unknown => {
    log.push('tab');
    return tab;
  });
  const ok = (launch_url = URL_OK) => new Response(JSON.stringify({ launch_url, app_domain: DOMAIN }));
  const refuse = (status: number, body: unknown) => () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const failure = () =>
    launchApp('home', BUILD, 'Moose Dash').then(
      () => 'started',
      (e) => (e as AppLaunchError).code,
    );

  beforeEach(() => {
    log = [];
    const document = window.document.implementation.createHTMLDocument();
    document.addEventListener('click', (e) => {
      const a = e.target as HTMLAnchorElement;
      log.push(`go ${a.rel} ${a.href}`);
      e.preventDefault();
    });
    tab = { closed: false, opener: window, document, close: () => log.push('close') };
    answer = () => ok();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('open', open);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    delete window.__TAURI_INTERNALS__;
    delete window.WorkFortAndroid;
  });

  it('opens the tab in the click, then goes to the launch URL once', async () => {
    const done = launchApp('my fort', BUILD, 'Moose <b>Dash</b>');
    expect(log[0]).toBe('tab');
    expect(tab.opener).toBeNull();
    expect(tab.document.body.innerHTML).toContain('Moose &lt;b&gt;Dash');
    await done;
    expect(log).toEqual(['tab', 'ask', `go noreferrer ${URL_OK}`]);
    expect(open).toHaveBeenCalledWith('about:blank', '_blank');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/forts/my%20fort/api/apps/launch');
    expect(JSON.parse(String(init.body))).toEqual({ project_id: 'prj_1', app_id: 'app_1', digest: BUILD.digest });
  });

  it('asks for a new ticket every time', async () => {
    await launchApp('home', BUILD, 'x');
    await launchApp('home', BUILD, 'x');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks for nothing when the browser blocks the tab', async () => {
    open.mockReturnValueOnce(null);
    expect(await failure()).toBe('tab_blocked');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('opens nothing when the player closed the tab', async () => {
    answer = () => {
      tab.closed = true;
      return ok();
    };
    expect(await failure()).toBe('started');
    expect(log).toEqual(['tab', 'ask']);
  });

  it.each([
    ['no_access', refuse(404, { code: 'no_access' })],
    ['build_not_available', refuse(409, { code: 'build_not_available' })],
    ['a_new_code', refuse(418, { code: 'a_new_code' })],
    ['session_expired', refuse(401, { code: 'session_expired' })],
    ['signed_out', refuse(401, { error: 'authentication required' })],
    ['not_served', refuse(404, '404 page not found')],
    ['unreachable', refuse(502, 'pylon unreachable')],
    ['unreachable', () => Promise.reject(new TypeError('offline'))],
    ['', refuse(500, 'oops')],
    ['', () => new Response('not JSON')],
    ['unsafe_url', () => ok(`https://a.${DOMAIN}.evil.com/#${TICKET}`)],
  ] as [string, () => Response][])('reports %j and closes the tab', async (code, response) => {
    answer = response;
    expect(await failure()).toBe(code);
    expect(log).toEqual(['tab', 'ask', 'close']);
  });

  it('never puts the ticket in an error or a log', async () => {
    const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    for (const body of [
      JSON.stringify({ launch_url: `http://a.${DOMAIN}/#${TICKET}`, app_domain: DOMAIN }),
      JSON.stringify({ launch_url: [`https://a.${DOMAIN}/#${TICKET}`] }),
    ]) {
      answer = () => new Response(body);
      const error = await launchApp('home', BUILD, 'x').catch((e) => e);
      expect(error).toBeInstanceOf(AppLaunchError);
      expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toContain(TICKET);
    }
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });

  it.each([['desktop'], ['Android']])('hands the whole URL to the system browser once (%s)', async (platform) => {
    const invoke = vi.fn(async (_cmd: string, _args?: unknown) => undefined);
    window.__TAURI_INTERNALS__ = { invoke } as typeof window.__TAURI_INTERNALS__;
    if (platform === 'Android') window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    await launchApp('home', BUILD, 'x');
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0].slice(0, 2)).toEqual(['open_external_url', { url: URL_OK }]);
    expect(open).not.toHaveBeenCalled();

    invoke.mockRejectedValueOnce('no browser');
    expect(await failure()).toBe('browser_failed');
    expect(open).not.toHaveBeenCalled();
  });

  describe('launchService', () => {
    const click = (isActive: boolean) =>
      Object.defineProperty(navigator, 'userActivation', { value: { isActive }, configurable: true });
    afterEach(() => { delete (navigator as { userActivation?: unknown }).userActivation; });

    it('asks for the route alone, and cuts its tab off from WorkFort', async () => {
      click(true);
      await launchService('my fort', 'rte_1', 'Admin');
      expect(tab.opener).toBeNull();
      expect(log).toEqual(['tab', 'ask', `go noreferrer ${URL_OK}`]);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/forts/my%20fort/api/apps/launch');
      expect(JSON.parse(String(init.body))).toEqual({ route_id: 'rte_1' });
    });

    it('opens and asks nothing without a click', async () => {
      click(false);
      const invoke = vi.fn();
      const code = () => launchService('home', 'rte_1', 'Admin').then(() => 'started', (e) => e.code);
      expect(await code()).toBe('no_click');
      window.__TAURI_INTERNALS__ = { invoke } as unknown as typeof window.__TAURI_INTERNALS__;
      expect(await code()).toBe('no_click');
      expect(log).toEqual([]);
      expect(invoke).not.toHaveBeenCalled();
    });

    it.each([['desktop'], ['Android']])('uses the system browser, never a window of the app (%s)', async (platform) => {
      const invoke = vi.fn(async (_cmd: string, _args?: unknown) => undefined);
      window.__TAURI_INTERNALS__ = { invoke } as unknown as typeof window.__TAURI_INTERNALS__;
      if (platform === 'Android') window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
      await launchService('home', 'rte_1', 'Admin');
      expect(invoke.mock.calls.map((c) => c.slice(0, 2))).toEqual([['open_external_url', { url: URL_OK }]]);
      expect(open).not.toHaveBeenCalled();
    });
  });
});
