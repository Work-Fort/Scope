import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack, type Component } from 'solid-js';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { ListPromotedWebBundlesResponse, PromotedWebBundle } from '@workfort/proto';
import { ArcadeError, arcadeBase, arcadeService, coverUrl, listArcadeGames } from '../lib/arcade';
import { AppLaunchError, launchApp, type AppBuild } from '../lib/app-launch';
import { BrowserUnfitError, canPlay, gamesError, opensLocally, refreshLocalGames } from '../lib/local-games';
import type { LocalBrowser } from '../lib/mobile';
import { localStack } from '../stores/local-stack';
import { requestOpenSettings } from '../stores/settings-request';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import { GamepadIcon } from './app-icon';

const SEARCH_DELAY_MS = 250;
/** Controls shown on a card before "Show all". */
const SHORT_CONTROLS = 3;

/** What to tell the player when a game didn't start: title and explanation. */
export function launchProblem(code: string): [string, string] {
  switch (code) {
    case 'no_access':
      return ["You can't play this game", "It's gone, or you don't have access to it any more."];
    case 'people_only':
      return ["You can't play this game", 'Only signed-in people can play, not services or agents.'];
    case 'build_not_available':
      return ['This build is no longer available', 'Reload Arcade to get the current build.'];
    case 'unreachable':
      return ["Can't reach the fort's Pylon", 'Pylon starts the games. Check your connection, then try again.'];
    case 'upstream_unreachable':
      return ["The game can't start right now", "A service it needs can't be reached. Try again later."];
    case 'rate_limited':
      return ['Too many games started', 'Wait a moment, then try again.'];
    case 'not_served':
      return ["Games can't be played on this fort yet", "Its Pylon isn't set up to start them."];
    case 'signed_out':
      return ["The fort didn't accept your sign-in", 'Sign in to the fort again, then press Play.'];
    case 'unsafe_url':
      return ["The game wasn't opened", "Its address isn't on this fort's domain for games. Tell a fort operator."];
    case 'tab_blocked':
      return ['Your browser blocked the new tab', 'Allow pop-ups for this site, then try again.'];
    case 'browser_failed':
      return ["Couldn't open your browser", 'Check that a default browser is set, then try again.'];
    case 'local_not_ready':
      return ["Games can't open yet", 'Update Local WorkFort in Settings, then press Play again.'];
    case 'no_apps':
      return ["Games can't open yet", 'No game is set up on this computer.'];
    default:
      return ["The game didn't start", 'Something went wrong. Try again.'];
  }
}

/** Why a browser can't open games: title and explanation. */
export function browserProblem(e: BrowserUnfitError): [string, string] {
  const name = e.browser?.name ?? 'Your default browser';
  const why = () => {
    if (e.failures.includes('cookie_dropped')) return "It doesn't keep the secure cookie that games on this computer need.";
    if (e.failures.includes('secure_context')) return "It doesn't treat games on this computer as secure.";
    if (e.failures.includes('storage_unavailable')) return "It can't store saved games. A private window can cause this.";
    if (e.failures.includes('not_reached')) return "It couldn't open a test page on this computer, or took too long to start.";
    return "The test page didn't finish.";
  };
  const next = e.others.length
    ? 'Try another browser. WorkFort tests it first and uses it for games from then on.'
    : 'Install Chrome, Edge or Firefox, then press Play again.';
  return [`${name} can't open games`, `${why()} ${next}`];
}

/**
 * Starts builds of games and keeps the last problem. `released`: they are the
 * games' current releases, not test builds.
 */
export function createPlayer<T extends AppBuild>(
  fort: () => string,
  explain: (code: string, build: T) => [string, string] = launchProblem,
  released = false,
) {
  const [starting, setStarting] = createSignal<T | null>(null);
  const [problem, setProblem] = createSignal<[string, string] | null>(null);
  const [checking, setChecking] = createSignal(false);
  const [browsers, setBrowsers] = createSignal<LocalBrowser[]>([]);
  let last: { build: T; title: string } | undefined;
  // `launchApp` opens the tab, so nothing may be awaited before it.
  const play = (build: T, title: string, browser?: string) => {
    if (starting()) return;
    last = { build, title };
    setStarting(() => build);
    setProblem(null);
    setBrowsers([]);
    const app = { projectId: build.projectId, appId: build.appId, digest: build.digest };
    launchApp(fort(), app, title, { browser, released, onCheck: () => setChecking(true) })
      .catch((e) => {
        if (e instanceof BrowserUnfitError) {
          console.warn(`A browser can't open games: ${e.failures.join(', ') || 'no result'}`);
          setProblem(browserProblem(e));
          setBrowsers(e.others);
          return;
        }
        const code = e instanceof AppLaunchError ? e.code : '';
        console.warn(`Could not start a game: ${code || 'unknown error'}`);
        setProblem(explain(code, build));
      })
      .finally(() => {
        setChecking(false);
        setStarting(null);
      });
  };
  /** Starts the last game again, in another browser. */
  const playIn = (browser: LocalBrowser) => {
    if (last) play(last.build, last.title, browser.id);
  };
  return { starting, checking, problem, browsers, play, playIn, canPlay: () => canPlay(fort()) };
}

type Player = Pick<ReturnType<typeof createPlayer>, 'checking' | 'problem' | 'browsers' | 'playIn'>;

/**
 * On Local WorkFort: asks whether games can open here, and says so if not. The
 * Play buttons follow the answer. Once per page.
 */
export const LocalGamesNote: Component<{ fort: string }> = (props) => {
  // The note below shows the reason.
  const refresh = () => void refreshLocalGames().catch(() => {});
  createEffect(
    // Again after an update of Local WorkFort.
    () => opensLocally(props.fort) && !localStack().applying,
    (ask) => {
      if (ask) refresh();
    },
  );
  return (
    <>
      <Show when={canPlay(props.fort) === 'no'}>
        <void-alert color="info" data-play-update>
          <void-alert-title>Update Local WorkFort to play</void-alert-title>
          <void-alert-description>This version can't open games yet.</void-alert-description>
          <void-alert-actions>
            <void-button size="sm" ref={voidOn('void-button', 'void-click', () => requestOpenSettings('local'))} data-action="local-update">
              Open settings
            </void-button>
          </void-alert-actions>
        </void-alert>
      </Show>
      <Show when={canPlay(props.fort) === 'unknown' && gamesError()}>
        {(reason) => (
          <void-alert color="error" data-play-unknown>
            <void-alert-title>Games can't open yet</void-alert-title>
            <void-alert-description>Local WorkFort reported a problem: {reason()}</void-alert-description>
            <void-alert-actions>
              <void-button size="sm" ref={voidOn('void-button', 'void-click', refresh)} data-action="local-retry">
                Try again
              </void-button>
            </void-alert-actions>
          </void-alert>
        )}
      </Show>
    </>
  );
};

/**
 * What the player needs to know besides the button: a check, or a problem.
 * `reveal` scrolls to it, for a button that can be far below.
 */
export const PlayMessages: Component<{ player: Player; reveal?: boolean }> = (props) => {
  const reveal = (el: HTMLElement) => {
    if (props.reveal) queueMicrotask(() => el.scrollIntoView?.({ block: 'nearest' }));
  };
  return (
    <>
      <Show when={props.player.checking()}>
        <void-alert color="info" ref={reveal} data-play-checking>
          <void-alert-title>Checking your browser</void-alert-title>
          <void-alert-description>A test page opens in it. The game follows if the browser passes.</void-alert-description>
        </void-alert>
      </Show>
      <Show when={props.player.problem()}>
        {(text) => (
          <void-alert color="error" ref={reveal} data-play-error>
            <void-alert-title>{text()[0]}</void-alert-title>
            <void-alert-description>{text()[1]}</void-alert-description>
            <Show when={props.player.browsers().length > 0}>
              <void-alert-actions>
                <For each={props.player.browsers()}>
                  {(b) => (
                    <void-button
                      size="sm"
                      ref={voidOn('void-button', 'void-click', () => props.player.playIn(b))}
                      data-browser={b.id}
                    >
                      Try {b.name}
                    </void-button>
                  )}
                </For>
              </void-alert-actions>
            </Show>
          </void-alert>
        )}
      </Show>
    </>
  );
};

export const PlayGame: Component<{ game: PromotedWebBundle; title: string; fort: string }> = (props) => {
  const player = createPlayer(() => props.fort, launchProblem, true);
  const starting = () => player.starting() !== null;
  const play = () => {
    const p = props.game.promotion;
    if (p) player.play(p, props.title);
  };

  return (
    <div class="arcade__play">
      <Show when={player.canPlay() === 'yes'}>
        <void-button
          variant="filled"
          aria-label={`Play ${props.title}`}
          aria-busy={starting() ? 'true' : 'false'}
          prop:disabled={!props.game.promotion}
          ref={voidOn('void-button', 'void-click', play)}
          data-action="play"
        >
          {starting() ? 'Starting…' : 'Play'}
        </void-button>
        <p class="arcade__saves">Saves are kept separately for each build.</p>
      </Show>
      <PlayMessages player={player} />
    </div>
  );
};

export const GameCover: Component<{ src?: string }> = (props) => {
  const [failed, setFailed] = createSignal(false);
  return (
    <div class="arcade__cover">
      <Show
        when={props.src && !failed()}
        fallback={
          <span class="arcade__placeholder" data-cover-placeholder>
            <GamepadIcon size={40} />
          </span>
        }
      >
        <void-image>
          {/* The title next to it names the game. */}
          <img src={props.src} alt="" width={640} height={360} loading="lazy" onError={() => setFailed(true)} />
        </void-image>
      </Show>
    </div>
  );
};

/** What a game is called: its build's title, else its project. */
export const gameTitle = (game: PromotedWebBundle | undefined): string =>
  game?.launch?.title || game?.projectName || 'Untitled game';

const GameCard: Component<{ game: PromotedWebBundle; base: string; fort: string; onTeam: (id: string) => void }> = (props) => {
  const navigate = useNavigate();
  const page = () => {
    const p = props.game.promotion;
    return p && `/forts/${[props.fort, 'arcade', p.projectId, p.appId].map(encodeURIComponent).join('/')}`;
  };
  const open = (e: MouseEvent) => {
    const href = page();
    if (!href || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  };
  const [allControls, setAllControls] = createSignal(false);
  const title = () => gameTitle(props.game);
  const team = () => props.game.teamDisplayName || props.game.teamId;
  const controls = () => props.game.launch?.controls ?? [];
  const shown = () => (allControls() ? controls() : controls().slice(0, SHORT_CONTROLS));
  const promoted = () => {
    const at = props.game.promotion?.promotedAt;
    return at ? timestampDate(at) : undefined;
  };
  return (
    <void-card variant="bordered" padding="none" data-game={props.game.promotion?.appId}>
      <void-card-body>
        <GameCover src={coverUrl(props.base, props.game)} />
        <div class="arcade__info">
          <h3 class="arcade__game-title">
            <a href={page()} onClick={open} data-action="open">{title()}</a>
          </h3>
          <PlayGame game={props.game} title={title()} fort={props.fort} />
          <Show when={props.game.teamId}>
            <void-button
              variant="outline"
              size="sm"
              aria-label={`Show games by ${team()}`}
              ref={voidOn('void-button', 'void-click', () => props.onTeam(props.game.teamId))}
              data-action="team"
            >
              {team()}
            </void-button>
          </Show>
          <Show when={controls().length > 0}>
            <dl class="arcade__controls" aria-label="Controls">
              <For each={shown()}>
                {(c) => (
                  <div>
                    <dt>{c.input}</dt>
                    <dd>{c.action}</dd>
                  </div>
                )}
              </For>
            </dl>
            <Show when={controls().length > SHORT_CONTROLS}>
              <void-button
                variant="ghost"
                size="sm"
                class="arcade__more"
                aria-expanded={allControls() ? 'true' : 'false'}
                ref={voidOn('void-button', 'void-click', () => setAllControls((v) => !v))}
                data-action="controls"
              >
                {allControls() ? 'Show fewer controls' : `Show all ${controls().length} controls`}
              </void-button>
            </Show>
          </Show>
          <Show when={promoted()}>
            {(at) => (
              <p class="arcade__date">
                Released <time datetime={at().toISOString()}>{formatHostDate(at(), { dateStyle: 'medium' })}</time>
              </p>
            )}
          </Show>
        </div>
      </void-card-body>
    </void-card>
  );
};

/**
 * Arcade (`/forts/:fort/arcade`): the games the signed-in user may play. The
 * server searches, filters and pages; the page holds one page of results. The
 * search and team filter live in the URL (`?q=`, `?team=`).
 */
const Arcade: Component = () => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  let root: HTMLDivElement | undefined;

  // A string, so the regular service poll doesn't reload the list.
  const base = createMemo(() => arcadeBase(params.fort, arcadeService()));
  const search = createMemo(() => new URLSearchParams(location.search));
  const text = createMemo(() => search().get('q') ?? '');
  const team = createMemo(() => search().get('team') ?? '');
  const filterKey = createMemo(() => JSON.stringify([base(), text(), team()]));

  // Tokens of the pages up to the current one; void as soon as the filter changes.
  const [visited, setVisited] = createSignal<{ key: string; tokens: string[] }>({ key: '', tokens: [''] });
  const tokens = createMemo(() => (visited().key === filterKey() ? visited().tokens : ['']));
  const goTo = (next: string[]) => setVisited({ key: filterKey(), tokens: next });

  const [result, setResult] = createSignal<ListPromotedWebBundlesResponse | null>(null);
  const [error, setError] = createSignal<ArcadeError | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [attempt, setAttempt] = createSignal(0);
  const [teamNames, setTeamNames] = createSignal<Record<string, string>>({});

  createEffect(
    () => ({ base: base(), text: text(), teamId: team(), pageToken: tokens().at(-1) ?? '', attempt: attempt() }),
    (q) => {
      if (!q.base) return;
      const abort = new AbortController();
      setLoading(true);
      setError(null);
      listArcadeGames(q.base, q, abort.signal).then(
        (page) => {
          if (abort.signal.aborted) return;
          setTeamNames((known) => {
            const next = { ...known };
            for (const g of page.bundles) if (g.teamDisplayName) next[g.teamId] = g.teamDisplayName;
            return next;
          });
          setResult(page);
          setLoading(false);
          if (root) root.scrollTop = 0;
        },
        (e) => {
          if (abort.signal.aborted) return;
          setResult(null);
          setError(e instanceof ArcadeError ? e : new ArcadeError(0, '', 'Could not reach the fort.'));
          setLoading(false);
        },
      );
      return () => abort.abort();
    },
  );

  const setFilter = (next: { q?: string; team?: string }, replace = false) => {
    const p = new URLSearchParams(location.search);
    for (const [key, value] of Object.entries(next)) {
      if (value) p.set(key, value);
      else p.delete(key);
    }
    const qs = p.toString();
    navigate(`${location.pathname}${qs ? `?${qs}` : ''}`, { replace });
  };

  // The field follows the URL (Back, a cleared search) but never undoes typing:
  // `written` is the search this page itself put in the URL last.
  const [draft, setDraft] = createSignal(untrack(text));
  let written: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  createEffect(text, (q) => {
    if (q === written) return;
    clearTimeout(timer);
    written = q;
    setDraft(q);
  });
  onCleanup(() => clearTimeout(timer));
  const onSearch = (value: string) => {
    setDraft(value);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = value.trim();
      if (q === text()) return;
      written = q;
      setFilter({ q }, true);
    }, SEARCH_DELAY_MS);
  };
  const clearFilters = () => {
    clearTimeout(timer);
    setDraft('');
    setFilter({ q: '', team: '' });
  };

  const retry = () => {
    // A page token the server no longer takes: start over.
    if (error()?.status === 400) goTo(['']);
    setAttempt((n) => n + 1);
  };

  const games = () => result()?.bundles ?? [];
  const filtered = () => Boolean(text() || team());
  const page = () => tokens().length;
  const nextToken = () => result()?.nextPageToken ?? '';
  const status = () => {
    if (loading()) return 'Loading games';
    const n = games().length;
    // An error or an empty list says so itself.
    if (error() || n === 0) return '';
    const count = `${n} ${n === 1 ? 'game' : 'games'}`;
    return page() > 1 || nextToken() ? `${count} on page ${page()}` : count;
  };

  return (
    <div class="arcade" ref={(el) => (root = el)}>
      <header>
        <h2 class="app-store__title">Arcade</h2>
        <p class="app-store__subtitle">Games made by the teams on this fort.</p>
      </header>

      <Show
        when={!error()?.notServed && base()}
        fallback={
          <void-empty bordered data-arcade-unavailable>
            <GamepadIcon size={32} />
            <h3>Arcade isn't available on this fort</h3>
            <p>Its Combine doesn't serve games yet.</p>
          </void-empty>
        }
      >
        {(url) => (
          <Show
            when={!error()?.noAccess}
            fallback={
              <void-empty bordered data-arcade-no-access>
                <GamepadIcon size={32} />
                <h3>You don't have access to Arcade</h3>
                <p>Ask a fort operator for access, or sign in with another account.</p>
                <void-actions>
                  <void-button ref={voidOn('void-button', 'void-click', retry)} data-action="retry">Try again</void-button>
                </void-actions>
              </void-empty>
            }
          >
            <div class="arcade__toolbar">
              <void-input
                type="search"
                class="app-store__search"
                placeholder="Search by game or team"
                aria-label="Search by game or team"
                prop:value={draft()}
                ref={voidOn('void-input', 'void-input', (e) => onSearch(e.detail.value))}
                data-arcade-search
              />
              <Show when={team()}>
                <void-tag
                  removable
                  color="info"
                  ref={voidOn('void-tag', 'void-remove', (e) => {
                    e.preventDefault();
                    setFilter({ team: '' });
                  })}
                  data-arcade-team
                >
                  Team: {teamNames()[team()] ?? 'selected team'}
                </void-tag>
              </Show>
            </div>
            <LocalGamesNote fort={params.fort} />
            <p class="arcade__status" role="status">{status()}</p>

            <Show when={error()}>
              {(e) => (
                <void-alert color="error" data-arcade-error>
                  <void-alert-title>Could not load the games</void-alert-title>
                  <void-alert-description>{e().message}</void-alert-description>
                  <void-alert-actions>
                    <void-button ref={voidOn('void-button', 'void-click', retry)} data-action="retry">Try again</void-button>
                  </void-alert-actions>
                </void-alert>
              )}
            </Show>

            <Show when={loading() && !result()}>
              <void-card-grid aria-hidden="true" data-arcade-loading>
                <For each={[1, 2, 3, 4, 5, 6, 7, 8]}>
                  {() => (
                    <void-card variant="bordered" padding="none">
                      <void-card-body>
                        <void-skeleton shape="rectangular" class="arcade__cover" />
                        <div class="arcade__info">
                          <void-skeleton shape="text" />
                          <void-skeleton shape="text" />
                        </div>
                      </void-card-body>
                    </void-card>
                  )}
                </For>
              </void-card-grid>
            </Show>

            <Show when={result()}>
              <Show
                when={games().length > 0}
                fallback={
                  <void-empty bordered data-arcade-empty>
                    <GamepadIcon size={32} />
                    <h3>{filtered() ? 'No games match' : 'No games yet'}</h3>
                    <p>
                      {filtered()
                        ? 'Try another title or team name.'
                        : 'A game shows up here when its team releases it and you may play it.'}
                    </p>
                    <Show when={filtered()}>
                      <void-actions>
                        <void-button ref={voidOn('void-button', 'void-click', clearFilters)} data-action="clear">Clear search</void-button>
                      </void-actions>
                    </Show>
                  </void-empty>
                }
              >
                <void-card-grid class="arcade__grid" aria-busy={loading() ? 'true' : 'false'}>
                  <For each={games()}>
                    {(game) => <GameCard game={game} base={url()} fort={params.fort} onTeam={(id) => setFilter({ team: id })} />}
                  </For>
                </void-card-grid>
              </Show>
              <Show when={page() > 1 || nextToken()}>
                <nav class="arcade__pager" aria-label="Pages">
                  <void-button
                    prop:disabled={loading() || page() === 1}
                    ref={voidOn('void-button', 'void-click', () => goTo(tokens().slice(0, -1)))}
                    data-action="previous"
                  >
                    Previous
                  </void-button>
                  <span>Page {page()}</span>
                  <void-button
                    prop:disabled={loading() || !nextToken()}
                    ref={voidOn('void-button', 'void-click', () => goTo([...tokens(), nextToken()]))}
                    data-action="next"
                  >
                    Next
                  </void-button>
                </nav>
              </Show>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  );
};

export default Arcade;
