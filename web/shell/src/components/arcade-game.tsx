// SPDX-License-Identifier: Apache-2.0
import { For, Show, createEffect, createMemo, createSignal, untrack, type Component } from 'solid-js';
import { useNavigate, useParams } from '@solidjs/router';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { PromotedWebBundle, WebBundleBuild, WebBundlePromotion, WebBundleVisibility } from '@workfort/proto';
import {
  ARCADE_CHANNEL,
  ArcadeError,
  arcadeBase,
  arcadeService,
  buildKey,
  coverUrl,
  findBuilds,
  getPromotion,
  getVisibility,
  isRelease,
  listAppChannels,
  listBuilds,
  setVisibility,
  visibilityOf,
  type AppRef,
  type Visibility,
} from '../lib/arcade';
import { approveRelease, FlowError, flowService, listReleases, readRelease, type Release } from '../lib/app-release';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import { GamepadIcon } from './app-icon';
import { createPlayer, GameCover, gameTitle, launchProblem, LocalGamesNote, PlayGame, PlayMessages } from './arcade';

const short = (hex: string) => hex.slice(0, 10);

const When: Component<{ at?: Timestamp }> = (props) => (
  <Show when={props.at} fallback="unknown">
    {(at) => {
      const date = () => timestampDate(at());
      return (
        <time datetime={date().toISOString()}>
          {formatHostDate(date(), { dateStyle: 'medium', timeStyle: 'short' })}
        </time>
      );
    }}
  </Show>
);

/** Loads whenever `key` changes, and keeps the last data meanwhile. A null key loads nothing. */
function createLoad<K, T>(key: () => K | null, load: (key: K, signal: AbortSignal) => Promise<T>) {
  const [data, setData] = createSignal<T | undefined>(undefined);
  const [error, setError] = createSignal<unknown>(undefined);
  const [loading, setLoading] = createSignal(true);
  createEffect(key, (k) => {
    if (k === null) {
      setLoading(false);
      return;
    }
    const abort = new AbortController();
    setLoading(true);
    load(k, abort.signal).then(
      (value) => {
        if (abort.signal.aborted) return;
        setData(() => value);
        setError(undefined);
        setLoading(false);
      },
      (e) => {
        if (abort.signal.aborted) return;
        setError(() => e ?? new Error('unknown'));
        setLoading(false);
      },
    );
    return () => abort.abort();
  });
  return { data, error, loading };
}

const refused = (e: unknown) => e instanceof ArcadeError && (e.noAccess || e.notServed);

const Digest: Component<{ digest: string; commit: string }> = (props) => {
  const [note, setNote] = createSignal('');
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(props.digest);
      setNote('Copied');
    } catch {
      setNote("Couldn't copy");
    }
    setTimeout(() => setNote(''), 2000);
  };
  return (
    <span class="arcade-game__digest">
      <code title={props.digest}>{short(props.digest)}</code>
      <void-button
        variant="ghost"
        size="sm"
        aria-label={`Copy the digest of build ${short(props.commit)}`}
        ref={voidOn('void-button', 'void-click', () => void copy())}
        data-action="copy"
      >
        {note() || 'Copy'}
      </void-button>
      <span class="arcade-game__sr" role="status">{note()}</span>
    </span>
  );
};

// --- Approving a release ------------------------------------------------------

/** What the user is asked to confirm: the frozen target and what is live right now. */
interface Comparison {
  release: Release;
  live: WebBundlePromotion | null;
  /** Upload times by {@link buildKey}; a build that was cleaned up has none. */
  builds: Map<string, WebBundleBuild>;
}

const uploaded = (c: Comparison, b: { sourceSha: string; digest: string } | null) =>
  b ? c.builds.get(buildKey(b))?.receipt?.uploadedAt : undefined;

/** A release of a build older than the live one. */
function isRollback(release: Release, live: WebBundlePromotion | null | undefined, builds: Map<string, WebBundleBuild>): boolean {
  if (!live) return false;
  const c = { release, live, builds };
  const [next, now] = [uploaded(c, release), uploaded(c, live)];
  return Boolean(next && now && timestampDate(next) < timestampDate(now));
}

const buildName = (b: { sourceSha: string; digest: string }) => `${short(b.sourceSha)} (digest ${short(b.digest)})`;

/** What differs from the comparison the user approved. */
function changesSince(old: Comparison, now: Comparison): string[] {
  const out: string[] = [];
  if (old.live?.revision !== now.live?.revision) {
    const was = old.live ? `build ${buildName(old.live)}, revision ${old.live.revision}` : 'nothing';
    out.push(
      now.live
        ? `Live is now build ${buildName(now.live)}, revision ${now.live.revision}. It was ${was}.`
        : `Nothing is live any more. It was ${was}.`,
    );
  }
  if (old.release.channel !== now.release.channel) {
    out.push(`The release is now for the channel ${now.release.channel}, not ${old.release.channel}.`);
  }
  if (buildKey(old.release) !== buildKey(now.release)) {
    out.push(`The release is now for build ${buildName(now.release)}, not ${buildName(old.release)}.`);
  }
  if (out.length === 0) out.push('Flow prepared the release again for the same build.');
  return out;
}

const BuildFacts: Component<{ heading: string; build: { sourceSha: string; digest: string } | null; at?: Timestamp; name: string }> = (props) => (
  <section class="arcade-game__facts" data-compare={props.name}>
    <h4>{props.heading}</h4>
    <Show when={props.build} fallback={<p>Nothing. This is the first release on this channel.</p>}>
      {(b) => (
        <dl>
          <div><dt>Commit</dt><dd><code title={b().sourceSha}>{short(b().sourceSha)}</code></dd></div>
          <div><dt>Built</dt><dd><When at={props.at} /></dd></div>
          <div><dt>Digest</dt><dd><code title={b().digest}>{short(b().digest)}</code></dd></div>
        </dl>
      )}
    </Show>
  </section>
);

const ApproveDialog: Component<{
  release: Release; base: string; fort: string; title: string;
  onClose: () => void;
  /** Something may have changed: read everything again. `done` says what happened, if it worked. */
  onChanged: (done?: string) => void;
}> = (props) => {
  const [seen, setSeen] = createSignal<Comparison | null>(null);
  const [busy, setBusy] = createSignal(true);
  const [changes, setChanges] = createSignal<string[]>([]);
  const [problem, setProblem] = createSignal<[string, string] | null>(null);
  const [gone, setGone] = createSignal(false);
  let closed = false;
  // The dialog is for this one item; what it shows is read again from Flow.
  const app = untrack(() => props.release);

  const compare = async (): Promise<Comparison | null> => {
    const release = await readRelease(props.fort, { id: app.itemId, title: app.itemTitle }, app);
    if (!release) return null;
    const live = await getPromotion(props.base, app, release.channel);
    const builds = await findBuilds(props.base, app, [release, ...(live ? [live] : [])].map(buildKey));
    return { release, live, builds };
  };

  const load = async (before: Comparison | null) => {
    setBusy(true);
    setProblem(null);
    try {
      const now = await compare();
      if (closed) return;
      if (now) {
        setChanges(before ? changesSince(before, now) : []);
        setSeen(now);
      } else {
        setGone(true);
      }
    } catch {
      if (closed) return;
      setSeen(null);
      setProblem(["Couldn't read what is live now", 'Nothing was released. Try again.']);
    } finally {
      if (!closed) setBusy(false);
    }
  };
  createEffect(() => app.itemId, () => {
    void load(null);
    return () => { closed = true; };
  });

  const approve = async () => {
    const c = seen();
    if (busy() || !c) return;
    setBusy(true);
    setProblem(null);
    try {
      await approveRelease(props.fort, c.release);
    } catch (e) {
      if (closed) return;
      const status = e instanceof FlowError ? e.status : 0;
      if (status === 409) {
        props.onChanged();
        await load(c);
        return;
      }
      if (status === 404 || status === 422) {
        // Not at its gate any more, for example because someone else decided.
        props.onChanged();
        setGone(true);
      } else if (status === 401 || status === 403) {
        setProblem(['You may not approve this release', 'Nothing was released.']);
      } else if (status === 502) {
        setProblem(["Combine didn't make the build live", `The release still waits for approval. The reason is on ${c.release.itemId} in Flow. Trying again is safe.`]);
      } else {
        setProblem(["Couldn't confirm the approval", 'It may or may not have reached Flow. Trying again is safe: a build goes live once.']);
      }
      setBusy(false);
      return;
    }
    // A gate can need more approvals, so ask what is live instead of assuming it.
    const live = await getPromotion(props.base, c.release, c.release.channel).catch(() => undefined);
    const name = short(c.release.sourceSha);
    const isLive = live && buildKey(live) === buildKey(c.release) && live.revision > c.release.priorRevision;
    props.onChanged(
      isLive
        ? `Build ${name} is now live on ${c.release.channel}.`
        : live === undefined
          ? `Your approval of build ${name} is saved. Couldn't check whether it is live yet.`
          : `Your approval of build ${name} is saved. It isn't live yet: the release may need more approvals.`,
    );
  };

  const rollback = () => {
    const c = seen();
    return c ? isRollback(c.release, c.live, c.builds) : false;
  };
  const verb = () => (rollback() ? 'Roll back' : 'Promote');
  const outdated = () => {
    const c = seen();
    return Boolean(c && (c.live?.revision ?? 0n) !== c.release.priorRevision);
  };

  return (
    <void-dialog
      prop:open={true}
      class="arcade-game__dialog"
      ref={voidOn('void-dialog', 'void-close', (e) => {
        if (e.target === e.currentTarget) props.onClose();
      })}
      data-approve-dialog
    >
      <void-dialog-title>{gone() ? 'Release no longer waiting' : `${verb()} ${props.title} on ${(seen()?.release ?? app).channel}?`}</void-dialog-title>
      <void-dialog-body>
        <div class="arcade-game__confirm">
          <Show when={gone()}>
            <p data-gone>This release doesn't wait for your approval any more. Someone else may have decided, or it was changed.</p>
          </Show>
          <Show when={!gone() && changes().length > 0}>
            <void-alert color="warning" data-changes>
              <void-alert-title>Nothing was released: this changed since you looked</void-alert-title>
              <void-alert-description>
                <ul><For each={changes()}>{(line) => <li>{line}</li>}</For></ul>
                Check the builds below, then approve again.
              </void-alert-description>
            </void-alert>
          </Show>
          <Show when={!gone() && !seen() && busy()}>
            <void-skeleton shape="text" /><void-skeleton shape="text" />
          </Show>
          <Show when={!gone() && seen()}>
            {(c) => (
              <>
                <div class="arcade-game__compare">
                  <BuildFacts name="now" heading="Live now" build={c().live} at={uploaded(c(), c().live)} />
                  <BuildFacts name="next" heading="Replaced by" build={c().release} at={uploaded(c(), c().release)} />
                </div>
                <Show when={outdated()}>
                  <p data-outdated>
                    Another build went live after this release was prepared. Flow will refuse the first approval, prepare
                    the release again and ask you once more.
                  </p>
                </Show>
              </>
            )}
          </Show>
          <Show when={problem()}>
            {(text) => (
              <void-alert color="error" data-approve-error>
                <void-alert-title>{text()[0]}</void-alert-title>
                <void-alert-description>{text()[1]}</void-alert-description>
              </void-alert>
            )}
          </Show>
        </div>
      </void-dialog-body>
      <void-dialog-actions>
        <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => props.onClose())} data-action="cancel">
          {gone() ? 'Close' : 'Cancel'}
        </void-button>
        <Show when={!gone()}>
          <Show
            when={seen() || busy()}
            fallback={<void-button variant="filled" ref={voidOn('void-button', 'void-click', () => void load(null))} data-action="reload">Try again</void-button>}
          >
            <void-button
              variant="filled"
              prop:disabled={busy() || !seen()}
              aria-busy={busy() ? 'true' : 'false'}
              ref={voidOn('void-button', 'void-click', () => void approve())}
              data-action="approve"
            >
              {verb()}
            </void-button>
          </Show>
        </Show>
      </void-dialog-actions>
    </void-dialog>
  );
};

// --- Who can play --------------------------------------------------------------

const VisibilitySetting: Component<{ base: string; app: AppRef; channel: string }> = (props) => {
  const loaded = createLoad(() => props.channel, (channel, signal) => getVisibility(props.base, props.app, channel, signal));
  const [saved, setSaved] = createSignal<WebBundleVisibility | undefined>(undefined);
  const [picked, setPicked] = createSignal<Visibility | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [outcome, setOutcome] = createSignal<'saved' | 'failed' | 'test_channel' | null>(null);
  const setting = () => saved() ?? loaded.data();
  const current = () => visibilityOf(setting());
  const choice = () => picked() ?? current();

  const save = async () => {
    if (saving() || choice() === current()) return;
    setSaving(true);
    setOutcome(null);
    try {
      const answer = await setVisibility(props.base, props.app, props.channel, choice());
      setSaved(() => answer);
      setPicked(null);
      setOutcome('saved');
    } catch (e) {
      if (e instanceof ArcadeError && e.status === 409 && e.code === 'test_channel') {
        // It became a test channel since this page read it: show what it is now.
        const now = await getVisibility(props.base, props.app, props.channel).catch(() => undefined);
        if (now) setSaved(() => now);
        setPicked(null);
        setOutcome('test_channel');
      } else {
        setOutcome('failed');
      }
    }
    setSaving(false);
  };

  return (
    <>
      <Show when={isRelease(setting()) && setting()?.canChange}>
        <section class="arcade-game__visibility" data-visibility={props.channel}>
          <h4>Who can play what is released on {props.channel}</h4>
          <void-radio-group
            aria-label={`Who can play what is released on ${props.channel}`}
            name={`visibility-${props.channel}`}
            prop:value={choice()}
            prop:disabled={saving()}
            ref={voidOn('void-radio-group', 'void-change', (e) => {
              setPicked(e.detail.value === 'signed_in' ? 'signed_in' : 'team');
              setOutcome(null);
            })}
          >
            <void-radio value="team">Owning team</void-radio>
            <void-radio value="signed_in">Everyone signed in</void-radio>
          </void-radio-group>
          <p class="arcade-game__quiet">
            Everyone signed in to this fort can play current and past releases on this channel. Test channels stay team-only.
          </p>
          <div class="arcade-game__row">
            <void-button
              size="sm"
              prop:disabled={saving() || choice() === current()}
              ref={voidOn('void-button', 'void-click', () => void save())}
              data-action="save-visibility"
            >
              {saving() ? 'Saving…' : 'Save'}
            </void-button>
            <span role="status">{outcome() === 'saved' ? 'Saved' : ''}</span>
          </div>
          <Show when={outcome() === 'failed'}>
            <void-alert color="error" data-visibility-error>
              <void-alert-title>Couldn't save who can play</void-alert-title>
              <void-alert-description>Check your connection and that you are still in the owning team, then try again.</void-alert-description>
            </void-alert>
          </Show>
        </section>
      </Show>
      <Show when={outcome() === 'test_channel'}>
        <void-alert color="warning" data-test-channel>
          <void-alert-title>Nothing was saved: {props.channel} is a test channel</void-alert-title>
          <void-alert-description>Only the owning team can play builds on a test channel.</void-alert-description>
        </void-alert>
      </Show>
    </>
  );
};

// --- Builds ----------------------------------------------------------------------

/** What to tell a tester when a build didn't start. */
function testProblem(code: string, live: boolean): [string, string] {
  if (!live && code === 'build_not_available') {
    return ["Test play isn't available on this fort yet", 'Only the live build can be played, or this build was removed.'];
  }
  if (!live && code === 'no_access') return ["You can't play this build", "Only members of the game's team can play test builds."];
  return launchProblem(code);
}

type TestBuild = AppRef & { digest: string; sourceSha: string; live: boolean };

const Builds: Component<{
  base: string; fort: string; app: AppRef; title: string; channels: PromotedWebBundle[]; onReload: () => void;
}> = (props) => {
  const [tokens, setTokens] = createSignal(['']);
  const [attempt, setAttempt] = createSignal(0);
  const list = createLoad(
    () => ({ token: tokens().at(-1) ?? '', attempt: attempt() }),
    ({ token }, signal) => listBuilds(props.base, props.app, token, signal),
  );
  const hasFlow = createMemo(() => Boolean(flowService()));
  // Only people who may see the builds are asked about releases.
  const allowed = createMemo(() => list.data() !== undefined);
  const waiting = createLoad(
    () => (allowed() && hasFlow() ? JSON.stringify([attempt(), props.channels.map((c) => String(c.promotion?.revision))]) : null),
    async (_, signal) => {
      const found = await listReleases(props.fort, props.app, signal);
      const live = props.channels.flatMap((c) => (c.promotion ? [c.promotion] : []));
      const builds = found.releases.length
        ? // Only tells a rollback from a promotion here; the dialog reads it again.
          await findBuilds(props.base, props.app, [...found.releases, ...live].map(buildKey), signal).catch(() => new Map<string, WebBundleBuild>())
        : new Map<string, WebBundleBuild>();
      return { ...found, builds };
    },
  );
  const [approving, setApproving] = createSignal<Release | null>(null);
  const [done, setDone] = createSignal('');
  const player = createPlayer<TestBuild>(() => props.fort, (code, b) => testProblem(code, b.live));

  let top: HTMLElement | undefined;
  const page = () => tokens().length;
  const goTo = (next: string[]) => {
    setTokens(next);
    top?.scrollIntoView?.({ block: 'start' });
  };
  const next = () => list.data()?.nextPageToken ?? '';
  const reload = () => {
    // A page token the server no longer takes: start over.
    const e = list.error();
    if (e instanceof ArcadeError && e.status === 400) setTokens(['']);
    setAttempt((n) => n + 1);
  };
  /** Channels whose players can be chosen. The live one can be set before its first release, so it is always asked about. */
  const releaseChannels = createMemo(() => [
    ...new Set([ARCADE_CHANNEL, ...props.channels.flatMap((c) => (c.promotion && isRelease(c.promotion) ? [c.promotion.channel] : []))]),
  ]);
  const liveOn = (channel: string) => props.channels.find((c) => c.promotion?.channel === channel)?.promotion;
  const rollback = (r: Release) => isRollback(r, liveOn(r.channel), waiting.data()?.builds ?? new Map());
  const waits = (b: WebBundleBuild) =>
    Boolean(b.receipt && waiting.data()?.releases.some((r) => buildKey(r) === buildKey(b.receipt!)));

  return (
    <Show when={!(list.error() && !allowed() && refused(list.error()))}>
      <Show when={!allowed() && list.error()}>
        <void-alert color="error" data-page-error>
          <void-alert-title>Part of this page couldn't be loaded</void-alert-title>
          <void-alert-description>The fort didn't answer as expected.</void-alert-description>
          <void-alert-actions>
            <void-button ref={voidOn('void-button', 'void-click', reload)} data-action="retry">Try again</void-button>
          </void-alert-actions>
        </void-alert>
      </Show>
      <Show when={allowed()}>
        <section class="arcade-game__builds" aria-label="Builds" data-builds>
          <header class="arcade-game__row">
            <h3>Builds</h3>
            <void-button variant="outline" size="sm" prop:disabled={list.loading()} ref={voidOn('void-button', 'void-click', () => { props.onReload(); reload(); })} data-action="refresh">
              Refresh
            </void-button>
          </header>

          <Show when={props.channels.length > 0} fallback={<p class="arcade-game__quiet">Nothing is live yet.</p>}>
            <ul class="arcade-game__live" aria-label="Live builds">
              <For each={props.channels}>
                {(c) => (
                  <li data-live={c.promotion?.channel}>
                    <void-badge color="success">{c.promotion?.channel}</void-badge>
                    <span>
                      <code title={c.promotion?.sourceSha}>{short(c.promotion?.sourceSha ?? '')}</code> since <When at={c.promotion?.promotedAt} />
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>

          <p role="status" class="arcade-game__done">{done()}</p>

          <Show when={(waiting.data()?.releases.length ?? 0) > 0}>
            <section class="arcade-game__waiting" aria-label="Waiting for your approval">
              <h4>Waiting for your approval</h4>
              <ul>
                <For each={waiting.data()!.releases} keyed={(r) => r.itemId}>
                  {(r) => (
                    <li data-release={r().itemId}>
                      <span>
                        Build <code title={r().sourceSha}>{short(r().sourceSha)}</code> on {r().channel}
                        <span class="arcade-game__quiet"> · {r().itemTitle}</span>
                      </span>
                      <void-button
                        variant="filled"
                        size="sm"
                        aria-label={`${rollback(r()) ? 'Roll back' : 'Promote'} ${r().channel} to build ${short(r().sourceSha)}`}
                        ref={voidOn('void-button', 'void-click', () => { setDone(''); setApproving(() => r()); })}
                        data-action="release"
                      >
                        {rollback(r()) ? 'Roll back…' : 'Promote…'}
                      </void-button>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          </Show>
          <Show when={waiting.error()}>
            <void-alert color="warning" data-flow-error>
              <void-alert-title>Couldn't ask Flow which releases wait for you</void-alert-title>
              <void-alert-description>The builds below are up to date. Refresh to ask again.</void-alert-description>
            </void-alert>
          </Show>
          <Show when={!waiting.error() && (waiting.data()?.unchecked ?? 0) > 0}>
            <p class="arcade-game__quiet" data-unchecked>
              A release of this game that waits for your approval may be missing here: {waiting.data()!.unchecked === 1 ? "1 item in Flow wasn't" : `${waiting.data()!.unchecked} items in Flow weren't`} checked. Open Flow to see everything that waits for you.
            </p>
          </Show>

          <p class="arcade-game__quiet">
            Test builds share browser storage with the live build, so each can see what the other left there. Saves are kept
            separately for each build.
          </p>
          <PlayMessages player={player} reveal />
          <Show when={list.error()}>
            <void-alert color="error" data-builds-error>
              <void-alert-title>Couldn't load the builds</void-alert-title>
              <void-alert-description>{list.error() instanceof ArcadeError ? (list.error() as ArcadeError).message : 'Could not reach the fort.'}</void-alert-description>
              <void-alert-actions>
                <void-button ref={voidOn('void-button', 'void-click', reload)} data-action="retry">Try again</void-button>
              </void-alert-actions>
            </void-alert>
          </Show>

          <void-table ref={(el) => (top = el)} stack="40rem" aria-label="Builds, newest first" aria-busy={list.loading() ? 'true' : 'false'}>
            <table>
              <thead>
                <tr>
                  <th scope="col" data-stack="title">Commit</th>
                  <th scope="col">Built</th>
                  <th scope="col">Digest</th>
                  <th scope="col">Status</th>
                  <th scope="col" data-stack="actions"><span class="arcade-game__sr">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                <For each={list.data()?.builds ?? []}>
                  {(b) => {
                    const r = b.receipt!;
                    const live = b.liveChannels.includes(ARCADE_CHANNEL);
                    const build: TestBuild = { ...props.app, digest: r.digest, sourceSha: r.sourceSha, live };
                    return (
                      <tr data-build={r.jobId}>
                        <td><code title={r.sourceSha}>{short(r.sourceSha)}</code></td>
                        <td><When at={r.uploadedAt} /></td>
                        <td><Digest digest={r.digest} commit={r.sourceSha} /></td>
                        <td>
                          <span class="arcade-game__badges">
                            <For each={b.liveChannels}>{(c) => <void-badge color="success">{c === ARCADE_CHANNEL ? 'Live' : `Live on ${c}`}</void-badge>}</For>
                            <Show when={waits(b)}><void-badge color="info">Waiting for approval</void-badge></Show>
                            <Show when={b.liveChannels.length === 0 && !waits(b)}><span class="arcade-game__quiet">Not live</span></Show>
                          </span>
                        </td>
                        <td>
                          <Show when={player.canPlay() === 'yes'}>
                            <void-button
                              variant="outline"
                              size="sm"
                              aria-label={`Play build ${short(r.sourceSha)}`}
                              aria-busy={player.starting() === build ? 'true' : 'false'}
                              prop:disabled={player.starting() !== null}
                              ref={voidOn('void-button', 'void-click', () => player.play(build, `${props.title} (build ${short(r.sourceSha)})`))}
                              data-action="play-build"
                            >
                              {player.starting() === build ? 'Starting…' : 'Play'}
                            </void-button>
                          </Show>
                        </td>
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
          </void-table>
          <Show when={page() > 1 || next()}>
            <nav class="arcade__pager" aria-label="Pages of builds">
              <void-button prop:disabled={list.loading() || page() === 1} ref={voidOn('void-button', 'void-click', () => goTo(tokens().slice(0, -1)))} data-action="previous">
                Previous
              </void-button>
              <span>Page {page()}</span>
              <void-button prop:disabled={list.loading() || !next()} ref={voidOn('void-button', 'void-click', () => goTo([...tokens(), next()]))} data-action="next">
                Next
              </void-button>
            </nav>
          </Show>

          <For each={releaseChannels()}>
            {(channel) => <VisibilitySetting base={props.base} app={props.app} channel={channel} />}
          </For>
        </section>
        <Show when={approving()}>
          {(r) => (
            <ApproveDialog
              release={r()}
              base={props.base}
              fort={props.fort}
              title={props.title}
              onClose={() => setApproving(null)}
              onChanged={(result) => {
                if (result) {
                  setDone(result);
                  setApproving(null);
                }
                props.onReload();
                reload();
              }}
            />
          )}
        </Show>
      </Show>
    </Show>
  );
};

const GameView: Component<{ base: string; fort: string; app: AppRef }> = (props) => {
  const navigate = useNavigate();
  const [attempt, setAttempt] = createSignal(0);
  const again = () => setAttempt((n) => n + 1);
  const channels = createLoad(attempt, (_, signal) => listAppChannels(props.base, props.app, signal));
  const live = () => channels.data()?.find((c) => c.promotion?.channel === ARCADE_CHANNEL);
  const any = () => live() ?? channels.data()?.[0];
  const title = () => (any() ? gameTitle(any()) : props.app.appId);

  return (
    <div class="arcade arcade-game">
      <div>
        <void-button variant="ghost" size="sm" ref={voidOn('void-button', 'void-click', () => navigate(`/forts/${encodeURIComponent(props.fort)}/arcade`))} data-action="back">
          ← Arcade
        </void-button>
      </div>
      <Show when={channels.error()}>
        <void-alert color="error" data-arcade-error>
          <void-alert-title>Couldn't load this game</void-alert-title>
          <void-alert-description>{channels.error() instanceof ArcadeError ? (channels.error() as ArcadeError).message : 'Could not reach the fort.'}</void-alert-description>
          <void-alert-actions>
            <void-button ref={voidOn('void-button', 'void-click', again)} data-action="retry">Try again</void-button>
          </void-alert-actions>
        </void-alert>
      </Show>
      <Show when={channels.data()}>
        {(entries) => (
          <>
            <LocalGamesNote fort={props.fort} />
            <header class="arcade-game__header">
              <Show when={live()}>{(g) => <GameCover src={coverUrl(props.base, g())} />}</Show>
              <div class="arcade__info">
                <h2 class="app-store__title">{title()}</h2>
                <Show when={any()?.teamId}><p class="app-store__subtitle">{any()!.teamDisplayName || any()!.teamId}</p></Show>
                <Show when={live()} fallback={<p class="arcade-game__quiet" data-not-live>There's no released version you can play here.</p>}>
                  {(g) => <PlayGame game={g()} title={title()} fort={props.fort} />}
                </Show>
                <Show when={live()?.launch?.controls.length}>
                  <dl class="arcade__controls" aria-label="Controls">
                    <For each={live()!.launch!.controls}>{(c) => <div><dt>{c.input}</dt><dd>{c.action}</dd></div>}</For>
                  </dl>
                </Show>
              </div>
            </header>
            <Builds base={props.base} fort={props.fort} app={props.app} title={title()} channels={entries()} onReload={again} />
          </>
        )}
      </Show>
      <Show when={channels.loading() && !channels.data()}>
        <void-skeleton shape="rectangular" class="arcade-game__placeholder" data-arcade-loading />
      </Show>
    </div>
  );
};

/**
 * One game (`/forts/:fort/arcade/:project/:app`): Play for everyone who may see
 * it, and its builds for those whom Combine shows them.
 */
const ArcadeGame: Component = () => {
  const params = useParams<{ fort: string; project: string; app: string }>();
  // A string, so the regular service poll doesn't reload the page.
  const base = createMemo(() => arcadeBase(params.fort, arcadeService()));
  const key = createMemo(() => (base() ? JSON.stringify([base(), params.fort, params.project, params.app]) : null));
  return (
    <Show
      when={key()}
      keyed
      fallback={
        <void-empty bordered data-arcade-unavailable>
          <GamepadIcon size={32} />
          <h3>Arcade isn't available on this fort</h3>
          <p>Its Combine doesn't serve games yet.</p>
        </void-empty>
      }
    >
      {(k) => {
        const [url, fort, projectId, appId] = JSON.parse(k) as string[];
        return <GameView base={url} fort={fort} app={{ projectId, appId }} />;
      }}
    </Show>
  );
};

export default ArcadeGame;
