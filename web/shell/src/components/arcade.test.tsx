import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import type { MemoryHistoryAdapter } from '@solidjs/router';
import { renderAtRoute } from '../test-router';
import Arcade from './arcade';
import { ARCADE_PAGE_SIZE, WEB_BUNDLE_CAPABILITY } from '../lib/arcade';
import { answerPromoted, GAMES } from '../lib/arcade.fixture';
import { resetLocalGames } from '../lib/local-games';
import { handleShellWsMessage } from '../stores/services';
import { enterNative, leaveNative } from '../lib/native.fixture';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

const combine = (extra: Record<string, unknown> = {}) => ({
  name: 'combine',
  label: 'Combine',
  route: '/combine',
  ui: true,
  connected: true,
  capabilities: [WEB_BUNDLE_CAPABILITY],
  capability_base_paths: { [WEB_BUNDLE_CAPABILITY]: '/api/v1/bundles' },
  ...extra,
});
const setServices = (data: unknown[]) => {
  handleShellWsMessage('home', { type: 'services_changed', data });
  flush();
};

type Body = Record<string, any>;
let calls: { url: string; body: Body }[];
let answer: (body: Body) => Response | Promise<Response>;
let dispose: () => void;
let history: MemoryHistoryAdapter;

const json = (r: { status: number; body: unknown }) => new Response(JSON.stringify(r.body), { status: r.status });
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const cards = () => [...document.querySelectorAll<HTMLElement>('[data-game]')];
const click = (el: Element | null) => {
  if (!el) throw new Error('nothing to click');
  el.dispatchEvent(new CustomEvent('void-click', { detail: {} }));
  flush();
};
const type = (value: string) => {
  $('[data-arcade-search]')!.dispatchEvent(new CustomEvent('void-input', { detail: { value } }));
  flush();
};
const mount = (path = '/forts/home/arcade') => {
  const root = document.createElement('div');
  document.body.append(root);
  ({ dispose, history } = renderAtRoute(path, () => <Arcade />, root));
  flush();
};
const idle = () =>
  vi.waitFor(() => {
    flush();
    expect($('[role="status"]')?.textContent).not.toBe('Loading games');
  });

beforeEach(() => {
  calls = [];
  answer = (body) => json(answerPromoted(body));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body ?? '{}'));
      calls.push({ url, body });
      return answer(body);
    }),
  );
  setServices([combine()]);
});

afterEach(() => {
  dispose();
  setServices([]);
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('Arcade', () => {
  it('asks Combine for all visible games and shows one page of 1,200', async () => {
    mount();
    await idle();
    expect(GAMES.length).toBeGreaterThanOrEqual(1000);
    expect(calls).toEqual([
      {
        url: '/forts/home/api/combine/api/v1/bundles/promoted',
        body: { all_projects: true, channel: 'live', page_size: ARCADE_PAGE_SIZE },
      },
    ]);
    expect(cards()).toHaveLength(ARCADE_PAGE_SIZE);

    const game = GAMES.findIndex((g) => g.launch!.cover && g.launch!.controls.length > 3);
    expect(game).toBeLessThan(ARCADE_PAGE_SIZE);
    const { promotion, launch, teamDisplayName } = GAMES[game];
    const card = cards()[game];
    expect(card.querySelector('h3')?.textContent).toBe(launch!.title);
    expect(card.querySelector('[data-action="team"]')?.textContent).toBe(teamDisplayName);
    expect(card.querySelector('time')?.getAttribute('datetime')).toMatch(/^2026-/);
    expect(card.querySelector('img')?.getAttribute('src')).toBe(
      `/forts/home/api/combine/api/v1/bundles/covers/${promotion!.projectId}/${promotion!.appId}/${promotion!.digest}`,
    );
    expect(card.querySelectorAll('dt')).toHaveLength(3);
    click(card.querySelector('[data-action="controls"]'));
    expect(card.querySelectorAll('dt')).toHaveLength(launch!.controls.length);
  });

  it('pages with the server tokens and keeps one page in the document', async () => {
    mount();
    await idle();
    click($('[data-action="next"]'));
    await idle();
    expect(calls[1].body.page_token).toBe(`p${ARCADE_PAGE_SIZE}`);
    expect(cards().map((c) => c.dataset.game)).toEqual(
      GAMES.slice(ARCADE_PAGE_SIZE, 2 * ARCADE_PAGE_SIZE).map((g) => g.promotion!.appId),
    );
    expect($('.arcade__pager')?.textContent).toContain('Page 2');
    click($('[data-action="previous"]'));
    await idle();
    expect(calls[2].body.page_token).toBeUndefined();
    expect(cards()[0].dataset.game).toBe(GAMES[0].promotion!.appId);
  });

  it('searches on the server once typing stops, from the first page', async () => {
    mount();
    await idle();
    click($('[data-action="next"]'));
    await idle();
    type('moo');
    type('moose games');
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    await idle();
    expect(calls[2].body).toEqual({
      all_projects: true,
      title_query: 'moose games',
      channel: 'live',
      page_size: ARCADE_PAGE_SIZE,
    });
    expect(history.get()).toBe('/forts/home/arcade?q=moose+games');
    expect(cards().length).toBeGreaterThan(0);
    for (const c of cards()) expect(c.textContent).toContain('Moose Games');
  });

  it('filters by a clicked team and removes the filter again', async () => {
    mount();
    await idle();
    const { teamId, teamDisplayName } = GAMES[0];
    click(cards()[0].querySelector('[data-action="team"]'));
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await idle();
    expect(calls[1].body).toMatchObject({ all_projects: true, team_ids: [teamId] });
    expect(cards()).toHaveLength(1200 / 60);
    const tag = $('[data-arcade-team]')!;
    expect(tag.textContent).toBe(`Team: ${teamDisplayName}`);

    tag.dispatchEvent(new CustomEvent('void-remove', { cancelable: true }));
    flush();
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    await idle();
    expect(calls[2].body.team_ids).toBeUndefined();
    expect($('[data-arcade-team]')).toBeNull();
  });

  it('restores search and team from the URL and names the team from the list', async () => {
    const g = GAMES[0];
    mount(`/forts/home/arcade?q=${encodeURIComponent(g.launch!.title)}&team=${g.teamId}`);
    await idle();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ title_query: g.launch!.title, team_ids: [g.teamId] });
    expect($<HTMLElement & { value: string }>('[data-arcade-search]')!.value).toBe(g.launch!.title);
    expect($('[data-arcade-team]')!.textContent).toBe(`Team: ${g.teamDisplayName}`);
  });

  it('ignores a late answer to an older search', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    answer = async (body) => {
      if (!body.title_query) await held;
      return json(answerPromoted(body));
    };
    mount();
    type('harbor');
    await vi.waitFor(() => expect(cards().length).toBeGreaterThan(0));
    release();
    await new Promise((r) => setTimeout(r, 20));
    flush();
    for (const c of cards()) expect(c.querySelector('h3')!.textContent).toContain('Harbor');
  });

  it('shows a placeholder for a missing cover and one that fails to load', async () => {
    mount();
    await idle();
    const without = GAMES.findIndex((g) => !g.launch!.cover);
    expect(cards()[without].querySelector('img')).toBeNull();
    expect(cards()[without].querySelector('[data-cover-placeholder]')).not.toBeNull();

    const withCover = cards()[GAMES.findIndex((g) => g.launch!.cover)];
    withCover.querySelector('img')!.dispatchEvent(new Event('error'));
    flush();
    expect(withCover.querySelector('img')).toBeNull();
    expect(withCover.querySelector('[data-cover-placeholder]')).not.toBeNull();
  });

  it('does not reload when the service poll brings the same services', async () => {
    mount();
    await idle();
    setServices([combine()]);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(1);
  });
});

describe('Arcade states', () => {
  it('shows placeholders while the first page loads', () => {
    answer = () => new Promise<Response>(() => {});
    mount();
    expect($('[data-arcade-loading]')).not.toBeNull();
    expect($('[role="status"]')!.textContent).toBe('Loading games');
  });

  it('tells an empty fort from a search without matches', async () => {
    answer = (body) => json(answerPromoted(body, []));
    mount();
    await idle();
    expect($('[data-arcade-empty]')!.textContent).toContain('No games yet');
    expect($('.arcade__pager')).toBeNull();
    type('nothing like this');
    await vi.waitFor(() => {
      flush();
      expect($('[data-arcade-empty]')!.textContent).toContain('No games match');
    });
    click($('[data-action="clear"]'));
    await vi.waitFor(() => expect(history.get()).toBe('/forts/home/arcade'));
    await idle();
    expect($<HTMLElement & { value: string }>('[data-arcade-search]')!.value).toBe('');
  });

  it('shows the server message and retries', async () => {
    answer = () => json({ status: 500, body: { code: 'internal', message: 'Storage is offline.' } });
    mount();
    await idle();
    expect($('[data-arcade-error]')!.textContent).toContain('Storage is offline.');
    answer = (body) => json(answerPromoted(body));
    click($('[data-action="retry"]'));
    await vi.waitFor(() => {
      flush();
      expect(cards()).toHaveLength(ARCADE_PAGE_SIZE);
    });
    expect($('[data-arcade-error]')).toBeNull();
  });

  it('says so when the caller has no access', async () => {
    answer = () => new Response('forbidden', { status: 403 });
    mount();
    await vi.waitFor(() => {
      flush();
      expect($('[data-arcade-no-access]')).not.toBeNull();
    });
    expect($('[data-arcade-search]')).toBeNull();
  });

  it('is unavailable when Combine does not serve the list yet', async () => {
    answer = () => new Response('404 page not found', { status: 404 });
    mount();
    await vi.waitFor(() => {
      flush();
      expect($('[data-arcade-unavailable]')).not.toBeNull();
    });
    expect($('[data-arcade-error]')).toBeNull();
  });

  it.each([
    ['the contract is not advertised', { capabilities: ['workfort.policy.v1'] }],
    ['its base path is unsafe', { capability_base_paths: { [WEB_BUNDLE_CAPABILITY]: '/../../hive/v1' } }],
  ])('is unavailable and sends nothing when %s', (_, extra) => {
    setServices([combine(extra)]);
    mount();
    expect($('[data-arcade-unavailable]')).not.toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('Play', () => {
  let launches: Body[];
  let refusal: { status: number; code: string } | null;
  let went: string[];

  beforeEach(() => {
    launches = [];
    went = [];
    refusal = null;
    answer = (body) => {
      if (!body.app_id) return json(answerPromoted(body));
      launches.push(body);
      if (refusal) return json({ status: refusal.status, body: { code: refusal.code } });
      return json({ status: 200, body: { launch_url: 'https://a.martianmoose.games/#t', app_domain: 'martianmoose.games' } });
    };
    vi.stubGlobal('open', () => {
      const tab = document.implementation.createHTMLDocument();
      tab.addEventListener('click', (e) => {
        went.push((e.target as HTMLAnchorElement).href);
        e.preventDefault();
      });
      return { document: tab, close() {} };
    });
  });

  it('starts the build on the card and says how saves are kept', async () => {
    mount();
    await idle();
    expect(cards()[0].textContent).toContain('Saves are kept separately for each build.');
    const play = cards()[0].querySelector('[data-action="play"]')!;
    expect(play.getAttribute('aria-label')).toBe(`Play ${GAMES[0].launch!.title}`);
    click(play);
    click(play); // A double click starts one game.
    await vi.waitFor(() => expect(went).toEqual(['https://a.martianmoose.games/#t']));
    const { projectId, appId, digest } = GAMES[0].promotion!;
    expect(launches).toEqual([{ project_id: projectId, app_id: appId, digest }]);
  });

  it.each([
    [404, 'no_access', "You can't play this game"],
    [403, 'people_only', 'Only signed-in people can play'],
    [409, 'build_not_available', 'This build is no longer available'],
    [502, '', "Can't reach the fort's Pylon"],
    [502, 'upstream_unreachable', "A service it needs can't be reached"],
    [429, 'rate_limited', 'Wait a moment, then try again.'],
    [401, 'session_expired', "The game didn't start"],
    [500, 'internal', "The game didn't start"],
    [400, 'invalid_request', "The game didn't start"],
  ])('explains %i %s on that card, and Play asks again', async (status, code, text) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    refusal = { status, code };
    mount();
    await idle();
    const play = cards()[1].querySelector('[data-action="play"]');
    click(play);
    await vi.waitFor(() => {
      flush();
      expect($('[data-play-error]')?.textContent).toContain(text);
    });
    expect(cards()[1].contains($('[data-play-error]'))).toBe(true);
    expect(cards()).toHaveLength(ARCADE_PAGE_SIZE);
    expect(launches).toHaveLength(1); // No automatic retry.

    refusal = null;
    click(play);
    await vi.waitFor(() => {
      flush();
      expect(went).toHaveLength(1);
      expect($('[data-play-error]')).toBeNull();
    });
    expect(launches).toHaveLength(2);
  });
});

describe('Play on Local WorkFort', () => {
  let ready: boolean;
  let broken: boolean;
  const local = '/forts/local/arcade';

  beforeEach(() => {
    resetLocalGames();
    broken = false;
    enterNative(async (cmd: string) => {
        if (cmd !== 'local_games') return null;
        if (broken) throw 'config.json is damaged';
        return { ready, port: ready ? 16189 : null, browsers: [], default_browser: null };
    });
    handleShellWsMessage('local', { type: 'services_changed', data: [combine()] });
  });
  afterEach(() => {
    leaveNative();
  });

  it.each([[true], [false]])('shows Play only when the versions can open games (%s)', async (can) => {
    ready = can;
    mount(local);
    await vi.waitFor(() => {
      flush();
      expect(cards().length).toBeGreaterThan(0);
      expect(document.querySelectorAll('[data-action="play"]')).toHaveLength(can ? cards().length : 0);
      // Said once, not on every card.
      expect(document.querySelectorAll('[data-play-update]')).toHaveLength(can ? 0 : 1);
      expect($('[data-play-unknown]')).toBeNull();
    });
  });

  it('says why Play is missing when Local WorkFort cannot answer', async () => {
    broken = true;
    ready = true;
    mount(local);
    await vi.waitFor(() => {
      flush();
      expect(cards().length).toBeGreaterThan(0);
      expect($('[data-play-unknown]')?.textContent).toContain('config.json is damaged');
      expect($('[data-action="play"]')).toBeNull();
    });
    broken = false;
    $('[data-action="local-retry"]')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => {
      flush();
      expect($('[data-play-unknown]')).toBeNull();
      expect($('[data-action="play"]')).not.toBeNull();
    });
  });
});
