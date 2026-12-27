// SPDX-License-Identifier: Apache-2.0
/** `/forts/:fort/projects/new`: create or import a project, or come back to a setup that isn't finished. */
import { createMemo, createSignal, For, onCleanup, onSettled, Show, type Component } from 'solid-js';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import { timestampDate, timestampMs } from '@bufbuild/protobuf/wkt';
import {
  ComponentAvailability, MergePolicy, ProvisioningErrorCode, PublicationApprovalMode, RepoVisibility,
  type PlanProjectResponse, type ProjectProvisioningRun, type RoleRecord, type TeamDirectory, type WorkflowTemplate,
} from '@workfort/proto';
import { getDirectory } from '../access/api';
import { Choice } from '../access/parts';
import { createSyncSignal } from '../lib/sync-signal';
import { services } from '../stores/services';
import { createTeam, listRoles, listRuns, listTemplates, newKey, planProject, ProvisioningFailure, startRun } from './api';
import { ForgeAccess } from './forge-access';
import {
  audienceText, availabilityText, canPublishFrom, choicesFor, componentProblems, emptyDraft, grantFor, hasProjectLead, hasRepository, kindName, MERGE_TEXT,
  planGaps, plural, projectProblems, publishes, repoName, runState, slugify, sourceProblems, standingConsent, visibilityName, wantsRemote,
  wideningOf, withoutLead, type Access, type Draft, type Mode, type Problems,
} from './model';
import { Button, errorText, Facts, failureText, Notice, Options, Part, Text } from './parts';
import { RunView } from './run';
import './projects.css';

const PAGES = ['Source', 'Project and team', 'Components', 'Setup'] as const;
const TOKEN_HELP = 'Goes to Combine only, never to Flow or an agent. WorkFort forgets it when the setup starts or you leave.';

const ProjectWizard: Component = () => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const query = createMemo(() => new URLSearchParams(location.search));
  const runId = createMemo(() => query().get('run') ?? '');
  const path = () => `/forts/${params.fort}/projects/new`;
  const openRun = (id: string) => navigate(`${path()}?run=${encodeURIComponent(id)}`, { replace: true });
  const has = (...names: string[]) => services().some((s) => s.enabled && s.connected && names.includes(s.name));
  const missing = createMemo(() => [['Flow', has('flow')], ['Hive', has('hive')]].filter(([, there]) => !there).map(([name]) => name).join(' and '));
  const [page, setPage] = createSignal(0);

  return (
    <div class="project-wizard">
      <void-page width="narrow">
        <void-page-head flush><h1>New project</h1></void-page-head>
        <void-stepper steps={PAGES.join(', ')} prop:value={runId() ? 3 : page()} />
        <Show when={services().length} fallback={<p class="project-quiet">Loading…</p>}>
          <Show when={runId()} keyed fallback={
            <Show when={!missing()} fallback={<Notice color="warning" name="missing">{missing()} can’t be reached in this fort right now, so a project can’t be set up.</Notice>}>
              <Start
                fort={params.fort} fresh={query().has('fresh')} has={has} onPage={setPage} onRun={openRun}
                onFresh={() => navigate(`${path()}?fresh`, { replace: true })}
              />
            </Show>
          }>
            {(id) => <RunView fort={params.fort} runId={id} onNew={() => navigate(`${path()}?fresh`)} />}
          </Show>
        </Show>
      </void-page>
    </div>
  );
};
export default ProjectWizard;

interface StartProps {
  fort: string; fresh: boolean; has: (...names: string[]) => boolean;
  onPage: (page: number) => void; onRun: (id: string) => void; onFresh: () => void;
}

/** Setups that aren't finished come first, whatever device they were started on. */
const Start: Component<StartProps> = (props) => {
  const [runs, setRuns] = createSignal<ProjectProvisioningRun[] | undefined>();
  const [next, setNext] = createSignal('');
  const [problem, setProblem] = createSignal('');
  const aborter = new AbortController();
  onCleanup(() => aborter.abort());
  const load = async (token = '') => {
    setProblem('');
    try {
      const answer = await listRuns(props.fort, token, aborter.signal);
      if (!token && !props.fresh && answer.runs.length === 1 && !answer.nextPageToken) return props.onRun(answer.runs[0]!.runId);
      setRuns((before) => [...(token ? before ?? [] : []), ...answer.runs]);
      setNext(answer.nextPageToken);
    } catch (e) {
      if (!aborter.signal.aborted) setProblem(failureText(e, 'Flow in this fort can’t set up projects'));
    }
  };
  onSettled(() => void load());
  return (
    <>
      <Show when={problem()}>
        <Notice color="error" name="runs-error">{problem()}</Notice>
        <div class="project-actions"><Button onPress={() => void load()}>Try again</Button></div>
      </Show>
      <Show when={runs()} fallback={<Show when={!problem()}><p class="project-quiet">Loading…</p></Show>}>
        {(list) => (
          <Show when={props.fresh || !list().length} fallback={
            <section class="project-stack" data-resume>
              <h2>Not finished yet</h2>
              <void-rows>
                <For each={list()} keyed={(r) => r.runId}>
                  {(r) => (
                    <void-row>
                      <void-row-text>
                        <span>{r().displayName || 'Project'}</span>
                        <Show when={r().createdAt}><span data-void-type="caption">Started {timestampDate(r().createdAt!).toLocaleString()}</span></Show>
                      </void-row-text>
                      <void-actions>
                        <void-state color={runState(r().state).color}>{runState(r().state).text}</void-state>
                        <Button size="sm" label={`Continue ${r().displayName}`} onPress={() => props.onRun(r().runId)}>Continue</Button>
                      </void-actions>
                    </void-row>
                  )}
                </For>
              </void-rows>
              <div class="project-actions">
                <Button variant="filled" onPress={props.onFresh}>Set up another project</Button>
                <Show when={next()}><Button onPress={() => void load(next())}>Show more</Button></Show>
              </div>
            </section>
          }>
            <Steps {...props} />
          </Show>
        )}
      </Show>
    </>
  );
};

/** What is being checked or was checked. A change of the draft makes it void. */
interface Checked { plan: PlanProjectResponse; access: Access; key: string }

const Steps: Component<StartProps> = (props) => {
  const { fort } = props;
  const forge = new ForgeAccess(fort);
  const [raw, setRaw] = createSyncSignal<Draft>(emptyDraft());
  const [page, setPage] = createSignal(0);
  const [token, setToken] = createSignal('');
  const [shown, setShown] = createSignal(false);
  const [busy, setBusy] = createSignal('');
  const [problem, setProblem] = createSignal('');
  const [checked, setChecked] = createSignal<Checked | undefined>();
  const [expired, setExpired] = createSignal(false);
  const [accepted, setAccepted] = createSignal<string[]>([]);
  const [directory, setDirectory] = createSignal<TeamDirectory | undefined>();
  const [roles, setRoles] = createSignal<RoleRecord[]>([]);
  const [templates, setTemplates] = createSignal<WorkflowTemplate[]>([]);
  const [listProblem, setListProblem] = createSignal('');
  const aborter = new AbortController();
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let root!: HTMLDivElement;
  onCleanup(() => { aborter.abort(); clearTimeout(expiry); forge.abandon(); });

  const combine = () => props.has('combine');
  const chat = () => props.has('sharkfin', 'chat');
  /** The draft without what this fort can't do. */
  const draft = createMemo((): Draft => {
    const d = raw();
    const mode = combine() ? d.mode : 'new';
    return { ...d, mode, repository: combine() && d.repository, channel: chat() && d.channel };
  });
  const change = (part: Partial<Draft>) => {
    setRaw((d) => ({ ...d, ...part }));
    setProblem('');
  };
  const rename = (name: string) => change({ name, ...(raw().slugEdited ? {} : { slug: slugify(name) }) });
  const typeToken = (value: string) => { setToken(value); forge.setToken(value); setProblem(''); };
  const chooseMode = (mode: Mode) => { typeToken(''); setShown(false); change({ mode, publication: 'off' }); };

  const loadLists = async () => {
    setListProblem('');
    const { signal } = aborter;
    const [teams, allRoles, allTemplates] = await Promise.allSettled([getDirectory(fort, signal), listRoles(fort, signal), listTemplates(fort, signal)]);
    if (signal.aborted) return;
    const failed = [teams, allRoles, allTemplates].find((r) => r.status === 'rejected');
    if (failed) setListProblem(`Some lists couldn’t be loaded. ${errorText((failed as PromiseRejectedResult).reason)}`);
    if (teams.status === 'fulfilled') setDirectory(teams.value);
    if (allRoles.status === 'fulfilled') {
      setRoles(allRoles.value);
      const like = (word: RegExp) => allRoles.value.find((r) => word.test(r.name))?.id ?? '';
      // Only a first suggestion, which the person sees and can change.
      setRaw((d) => ({ ...d, leadRole: d.leadRole || like(/\blead\b/i), devRole: d.devRole || like(/\bdev(eloper)?\b/i) }));
    }
    if (allTemplates.status === 'fulfilled') {
      setTemplates(allTemplates.value);
      setRaw((d) => ({ ...d, templateId: d.templateId || (allTemplates.value.find((t) => /sdlc/i.test(t.key))?.id ?? '') }));
    }
  };
  onSettled(() => void loadLists());

  const problems = createMemo((): Problems => {
    token();
    const all = [sourceProblems(draft(), forge.hasToken), projectProblems(draft()), componentProblems(draft(), forge.hasToken)][page()] ?? {};
    return shown() ? all : {};
  });
  const goTo = (to: number) => {
    setShown(false);
    setProblem('');
    setPage(to);
    props.onPage(to === 3 ? 2 : to);
    // The heading of the new page: where reading goes on.
    setTimeout(() => {
      root.scrollIntoView?.({ block: 'start' });
      root.querySelector<HTMLElement>('h2')?.focus();
    });
  };
  const working = async (what: string, call: () => Promise<void>) => {
    if (busy()) return;
    setBusy(what);
    setProblem('');
    try {
      await call();
    } catch (e) {
      if (!aborter.signal.aborted) setProblem(failureText(e, 'This fort can’t do this'));
    } finally {
      setBusy('');
    }
  };
  /** Access that was made for a wizard that is closed by now is withdrawn at once. */
  const connect = async (d: Draft): Promise<Access> => {
    try {
      return await forge.ensure(d);
    } catch (e) {
      if (e instanceof ProvisioningFailure && e.unsupported) {
        throw new Error(d.mode === 'fork' ? 'Combine in this fort can’t contribute through a fork yet. It may need an update.'
          : 'Combine in this fort can’t use a GitHub token yet. It may need an update. Public repositories can be imported without one.');
      }
      throw e;
    } finally {
      if (aborter.signal.aborted) forge.abandon();
    }
  };
  const next = () => {
    const d = draft();
    const bad = [sourceProblems(d, forge.hasToken), projectProblems(d), componentProblems(d, forge.hasToken)][page()]!;
    setShown(true);
    if (Object.keys(bad).length) return;
    if (page() === 0) {
      const name = d.mode === 'new' ? '' : repoName(d.mode === 'fork' ? d.upstreamUrl : d.sourceUrl);
      if (name && !d.name) rename(name);
      goTo(1);
    } else if (page() === 1) {
      // Wrong access is said here, next to the way back, and not after all the other choices.
      void working('access', async () => { await connect(d); goTo(2); });
    } else {
      void check();
    }
  };
  const check = () => working('check', async () => {
    const d = draft();
    const access = await connect(d);
    const plan = await planProject(fort, choicesFor(d, access));
    if (aborter.signal.aborted) return;
    clearTimeout(expiry);
    setExpired(false);
    if (plan.expiresAt) expiry = setTimeout(() => setExpired(true), Math.max(0, timestampMs(plan.expiresAt) - Date.now()));
    setChecked({ plan, access, key: newKey() });
    setAccepted([]);
    goTo(3);
  });
  const start = () => working('start', async () => {
    const { plan, key } = checked()!;
    try {
      const run = await startRun(fort, plan.planId, key);
      forge.started();
      props.onRun(run.runId);
    } catch (e) {
      const { PLAN_EXPIRED, PLAN_CONSUMED, CONFIRMATION_REQUIRED } = ProvisioningErrorCode;
      if (e instanceof ProvisioningFailure && [PLAN_EXPIRED, PLAN_CONSUMED, CONFIRMATION_REQUIRED].includes(e.code)) setExpired(true);
      throw e;
    }
  });

  return (
    <div ref={root} class="project-stack" inert={!!busy()} data-page={page()}>
      <Show when={listProblem()}>
        <Notice color="error" name="lists-error">{listProblem()}</Notice>
        <div class="project-actions"><Button onPress={() => void loadLists()}>Load again</Button></div>
      </Show>
      <Show when={page() === 0}>
        <SourcePage draft={draft()} problems={problems()} combine={combine()} token={token()} onToken={typeToken} onMode={chooseMode} onChange={change} />
      </Show>
      <Show when={page() === 1}>
        <TeamPage
          fort={fort} draft={draft()} problems={problems()} directory={directory()} onName={rename} onChange={change}
          onTeam={(id) => { void getDirectory(fort, aborter.signal).then(setDirectory, () => {}); change({ teamId: id }); }}
        />
      </Show>
      <Show when={page() === 2}>
        <ComponentsPage
          draft={draft()} problems={problems()} combine={combine()} chat={chat()} roles={roles()} templates={templates()}
          token={token()} onToken={typeToken} onChange={change}
        />
      </Show>
      <Show when={page() === 3 && checked()}>
        {(c) => (
          <Preview
            draft={draft()} checked={c()} expired={expired()} accepted={accepted()} teamProjects={directory()?.teams.find((t) => t.id === draft().teamId)?.projects.length ?? 0}
            teamName={teamName(directory(), draft().teamId)}
            onAccept={(what, on) => setAccepted((all) => (on ? [...all, what] : all.filter((a) => a !== what)))}
          />
        )}
      </Show>
      <Show when={problem()}><Notice color="error" name="problem">{problem()}</Notice></Show>
      <div class="project-actions project-actions--end">
        <Show when={page() > 0}><Button variant="ghost" onPress={() => goTo(page() - 1)}>Back</Button></Show>
        <Show when={page() < 3} fallback={
          <>
            <Button onPress={() => void check()}>{busy() === 'check' ? 'Checking…' : 'Check again'}</Button>
            <Button variant="filled" disabled={!!busy() || !startable(draft(), checked(), expired(), accepted())} onPress={() => void start()}>
              {busy() === 'start' ? 'Starting…' : 'Set up the project'}
            </Button>
          </>
        }>
          <Button variant="filled" onPress={next}>
            {busy() === 'access' ? 'Checking access…' : busy() === 'check' ? 'Checking…' : page() === 2 ? 'Preview' : 'Continue'}
          </Button>
        </Show>
      </div>
    </div>
  );
};

const teamName = (directory: TeamDirectory | undefined, id: string) => {
  const team = directory?.teams.find((t) => t.id === id);
  return team ? team.displayName || team.slug : '';
};
const startable = (d: Draft, c: Checked | undefined, expired: boolean, accepted: string[]) =>
  !!c && !expired && c.plan.canStart && !planGaps(d, c.plan).length && wideningOf(c.plan, c.access).every((w) => accepted.includes(w));

interface PageProps { draft: Draft; problems: Problems; onChange: (part: Partial<Draft>) => void }
interface TokenProps { token: string; onToken: (token: string) => void }

const TokenField: Component<TokenProps & { problems: Problems; about: string }> = (props) => (
  <Text label="GitHub token" name="token" type="password" value={props.token} onInput={props.onToken} error={props.problems.token} helper={`${props.about} ${TOKEN_HELP}`} />
);

// --- 1. Source ------------------------------------------------------------------

const SourcePage: Component<PageProps & TokenProps & { combine: boolean; onMode: (mode: Mode) => void }> = (props) => (
  <section class="project-stack">
    <h2 tabindex="-1">Where does the project come from?</h2>
    <Show when={!props.combine}><Notice color="warning">Combine can’t be reached in this fort, so a project can’t have a repository right now.</Notice></Show>
    <Options
      label="Source" name="mode" value={props.draft.mode} onChange={(v) => props.onMode(v as Mode)}
      options={[
        { value: 'new', title: 'New project', about: 'Start with an empty repository in this fort.' },
        { value: 'import', title: 'Import a repository', about: 'Bring in a repository that you or your team manage.', disabled: !props.combine },
        { value: 'fork', title: 'Contribute through a fork', about: 'Work on someone else’s project. Agents push to your fork and open pull requests in the original.', disabled: !props.combine },
      ]}
    />
    <Show when={props.draft.mode === 'new' && props.combine}>
      <Part
        name="remote" title="Also create it on GitHub" about="A new GitHub repository, linked to the one in this fort." on={props.draft.remote}
        onChange={(remote) => props.onChange({ remote, publication: 'off' })}
      >
        <Text label="GitHub account or organization" name="remoteOwner" value={props.draft.remoteOwner} error={props.problems.remoteOwner} onInput={(remoteOwner) => props.onChange({ remoteOwner })} />
        <Options
          label="Who can see it on GitHub" name="remoteVisibility" value={props.draft.remoteVisibility}
          onChange={(v) => props.onChange({ remoteVisibility: v as Draft['remoteVisibility'] })}
          options={[
            { value: 'private', title: 'Private', about: 'Only people with access on GitHub.' },
            { value: 'public', title: 'Public', about: 'Anyone on the internet.' },
          ]}
        />
        <TokenField token={props.token} onToken={props.onToken} problems={props.problems} about="Needs the right to create this repository." />
      </Part>
    </Show>
    <Show when={props.draft.mode === 'import'}>
      <Text label="Repository address" name="sourceUrl" type="url" value={props.draft.sourceUrl} error={props.problems.sourceUrl} placeholder="https://github.com/owner/repo" onInput={(sourceUrl) => props.onChange({ sourceUrl })} />
      <Options
        label="Who can read it now" name="sourcePrivate" value={props.draft.sourcePrivate ? 'private' : 'public'}
        onChange={(v) => props.onChange({ sourcePrivate: v === 'private' })}
        options={[
          { value: 'public', title: 'Public', about: 'Anyone can read it. No token needed.' },
          { value: 'private', title: 'Private', about: 'Combine reads it with your own access.' },
        ]}
      />
      <Show when={props.draft.sourcePrivate}>
        <TokenField token={props.token} onToken={props.onToken} problems={props.problems} about="Needs read access to this repository." />
      </Show>
    </Show>
    <Show when={props.draft.mode === 'fork'}>
      <Text label="Original repository" name="upstreamUrl" type="url" value={props.draft.upstreamUrl} error={props.problems.upstreamUrl} placeholder="https://github.com/project/repo" helper="The code comes from here, and pull requests are opened here." onInput={(upstreamUrl) => props.onChange({ upstreamUrl })} />
      <Text label="Your fork" name="forkUrl" type="url" value={props.draft.forkUrl} error={props.problems.forkUrl} placeholder="https://github.com/you/repo" helper="Branches are pushed here. Combine checks with GitHub that it is a fork of the original." onInput={(forkUrl) => props.onChange({ forkUrl })} />
      <Text label="Base branch" name="baseRef" value={props.draft.baseRef} placeholder="The original’s default branch" helper="Leave it empty for the default branch, such as main or master." onInput={(baseRef) => props.onChange({ baseRef })} />
      <TokenField token={props.token} onToken={props.onToken} problems={props.problems} about="Needs write access to your fork, and the right to read the original and open pull requests there." />
    </Show>
  </section>
);

// --- 2. Project and team --------------------------------------------------------

/** The page never holds more than a few teams, whatever the fort has. */
const TEAMS_SHOWN = 6;

const TeamPage: Component<PageProps & { fort: string; directory?: TeamDirectory; onName: (name: string) => void; onTeam: (id: string) => void }> = (props) => {
  const [query, setQuery] = createSignal('');
  const [adding, setAdding] = createSignal(false);
  const [name, setName] = createSignal('');
  const [problem, setProblem] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  let asked = { name: '', key: '' };
  const teams = () => props.directory?.teams ?? [];
  const found = createMemo(() => {
    const words = query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    return teams().filter((t) => words.every((w) => `${t.displayName} ${t.slug}`.toLowerCase().includes(w)));
  });
  /** The chosen team stays in sight, also when the search doesn't find it. */
  const listed = createMemo(() => {
    const chosen = teams().filter((t) => t.id === props.draft.teamId);
    return [...chosen, ...found().filter((t) => t.id !== props.draft.teamId)].slice(0, TEAMS_SHOWN);
  });
  const add = async () => {
    const wanted = name().trim();
    if (!wanted || busy()) return;
    setBusy(true);
    setProblem('');
    if (asked.name !== wanted) asked = { name: wanted, key: newKey() };
    try {
      const team = await createTeam(props.fort, wanted, asked.key);
      props.onTeam(team.id);
      setQuery('');
      setAdding(false);
    } catch (e) {
      setProblem(failureText(e, 'Hive in this fort can’t create teams from here'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="project-stack">
      <h2 tabindex="-1">Name it and choose its team</h2>
      <Text label="Project name" name="name" value={props.draft.name} error={props.problems.name} onInput={props.onName} />
      <Text
        label="Short name" name="slug" value={props.draft.slug} error={props.problems.slug}
        helper="Names the repository, the channel, its handle and the agents. It can’t be changed here later."
        onInput={(slug) => props.onChange({ slug, slugEdited: true })}
      />
      <div class="project-stack project-stack--tight" data-teams>
        <Text label="Team" name="teamSearch" value={query()} error={props.problems.teamId} placeholder={`Search ${plural(teams().length, 'team')}`} onInput={setQuery} />
        <Show when={listed().length} fallback={<p class="project-quiet">{props.directory ? 'No team matches.' : 'Loading…'}</p>}>
          <Options
            label="Choose a team" name="team" value={props.draft.teamId} onChange={(teamId) => props.onChange({ teamId })}
            options={listed().map((t) => ({ value: t.id, title: t.displayName || t.slug, about: `${plural(t.members.length, 'member')}, ${plural(t.projects.length, 'project')}` }))}
          />
        </Show>
        <Show when={found().length > TEAMS_SHOWN}><p class="project-quiet" aria-live="polite">{plural(found().length, 'team')} match. Type more to narrow them down.</p></Show>
        <Show when={adding()} fallback={<div class="project-actions"><Button size="sm" onPress={() => setAdding(true)}>Create a new team</Button></div>}>
          <div class="project-ask" data-new-team>
            <Text label="New team’s name" name="newTeam" value={name()} error={problem()} helper="The team is created now, with you as its first member. It stays when the setup is cancelled." onInput={setName} />
            <div class="project-actions">
              <Button size="sm" variant="filled" disabled={busy() || !name().trim()} onPress={() => void add()}>{busy() ? 'Creating…' : 'Create team'}</Button>
              <Button size="sm" onPress={() => setAdding(false)}>Not now</Button>
            </div>
          </div>
        </Show>
      </div>
    </section>
  );
};

// --- 3. Components and policies ---------------------------------------------------

const NEEDS_LEAD = 'Needs a Lead agent with “Lead of this project” turned on.';

const ComponentsPage: Component<PageProps & TokenProps & { combine: boolean; chat: boolean; roles: RoleRecord[]; templates: WorkflowTemplate[] }> = (props) => {
  const d = () => props.draft;
  const role = (label: string, name: 'leadRole' | 'devRole') => (
    <void-field label={label} error={props.problems[name]}>
      <Choice
        label={label} value={d()[name]} onChange={(v) => props.onChange({ [name]: v })}
        options={[{ value: '', label: 'Choose a role' }, ...props.roles.map((r) => ({ value: r.id, label: r.name }))]}
      />
    </void-field>
  );
  const noPublishing = () => (!d().board ? 'Publishing needs a board, where each change is reviewed.' : '');
  return (
    <section class="project-stack">
      <h2 tabindex="-1">What does the project need?</h2>
      <p class="project-quiet">Everything is private to the team unless you choose otherwise.</p>
      <Part
        name="repository" title="Repository" about="Code in Combine." on={hasRepository(d())}
        locked={!props.combine ? 'Combine can’t be reached in this fort right now.' : d().mode !== 'new' ? 'Needed for the source you chose.' : d().remote ? 'Needed for the GitHub repository you chose.' : undefined}
        onChange={(repository) => props.onChange({ repository })}
      >
        <Options
          label="Who can see the repository" name="repoAudience" value={d().repoAudience} onChange={(v) => props.onChange({ repoAudience: v as Draft['repoAudience'] })}
          options={[
            { value: 'team', title: 'The team', about: 'Everyone in the team, also those who work on its other projects.' },
            { value: 'fort', title: 'The whole fort', about: 'Everyone who is signed in to this fort.' },
          ]}
        />
      </Part>
      <Part
        name="channel" title="Channel" about={`A chat channel with the handle @${d().slug}.`} on={d().channel}
        locked={props.chat ? undefined : 'Chat can’t be reached in this fort right now.'} onChange={(channel) => props.onChange({ channel })}
      >
        <Options
          label="Who can see the channel" name="channelAudience" value={d().channelAudience} onChange={(v) => props.onChange({ channelAudience: v as Draft['channelAudience'] })}
          options={[
            { value: 'members', title: 'You and the project’s agents', about: 'You can add others in chat later.' },
            { value: 'team', title: 'The team', about: 'Everyone in the team, also those who work on its other projects.' },
            { value: 'fort', title: 'The whole fort', about: 'Everyone who is signed in to this fort.' },
          ]}
        />
      </Part>
      <Part name="board" title="Board" about="Work items with review steps, in Flow." on={d().board} onChange={(board) => props.onChange({ board, ...(board ? {} : { publication: 'off' as const }) })}>
        <void-field label="Workflow" error={props.problems.templateId}>
          <Choice
            label="Workflow" value={d().templateId} onChange={(templateId) => props.onChange({ templateId })}
            options={[{ value: '', label: 'Choose a workflow' }, ...props.templates.map((t) => ({ value: t.id, label: t.name || t.key }))]}
          />
        </void-field>
      </Part>
      <Part
        name="lead" title="Lead agent" about="Plans and reviews. Sleeps until it is needed." on={d().lead}
        onChange={(lead) => props.onChange({ lead, ...(lead ? {} : withoutLead(d())) })}
      >
        {role('Lead’s role', 'leadRole')}
        <Part
          name="leadsProject" title="Lead of this project" about="Needed if it may publish or merge. The policies below still decide what it may do." on={d().leadsProject}
          onChange={(leadsProject) => props.onChange({ leadsProject, ...(leadsProject ? {} : withoutLead(d())) })}
        />
      </Part>
      <Part name="dev" title="Dev agent" about="Writes code, always on its own branches. Sleeps until it is needed." on={d().dev} onChange={(dev) => props.onChange({ dev })}>
        {role('Dev’s role', 'devRole')}
      </Part>

      <Show when={hasRepository(d()) && (d().mode !== 'new' || wantsRemote(d()))}>
        <section class="project-stack" data-policy="publication">
          <h3>What may leave the fort</h3>
          <p class="project-quiet">Nothing is published by itself unless you allow it here. You can take that back at any time.</p>
          <Show when={noPublishing()}><Notice>{noPublishing()}</Notice></Show>
          <Options
            label="Publishing to GitHub" name="publication" value={d().mode === 'fork' && d().publication === 'off' ? 'ask' : d().publication}
            onChange={(v) => props.onChange({ publication: v as Draft['publication'] })}
            options={[
              ...(d().mode === 'fork' ? [] : [{ value: 'off', title: 'Nothing leaves', about: 'Changes stay in this fort.' }]),
              { value: 'ask', title: 'Ask me about each change', about: 'A person approves every branch and pull request before it is published.', disabled: !canPublishFrom(d()) },
              {
                value: 'lead', title: 'A Lead may publish after review',
                about: hasProjectLead(d()) ? 'Standing consent to push branches and to open pull requests, without asking each time.' : NEEDS_LEAD,
                disabled: !canPublishFrom(d()) || !hasProjectLead(d()),
              },
            ]}
          />
          <Show when={d().mode === 'import' && !d().sourcePrivate && publishes(d())}>
            <TokenField token={props.token} onToken={props.onToken} problems={props.problems} about="Needs write access to the repository." />
          </Show>
        </section>
      </Show>
      <Show when={hasRepository(d())}>
        <section class="project-stack" data-policy="merge">
          <h3>Who may merge</h3>
          <Show when={d().mode !== 'fork'} fallback={
            <div class="project-option project-option--on" data-merge-upstream>
              <strong>{MERGE_TEXT[MergePolicy.UPSTREAM_ONLY]!.title}</strong>
              <span class="project-quiet">{MERGE_TEXT[MergePolicy.UPSTREAM_ONLY]!.about}</span>
            </div>
          }>
            <Options
              label="Merging into the main branch" name="merge" value={d().merge} onChange={(v) => props.onChange({ merge: v as Draft['merge'] })}
              options={[
                { value: 'lead', ...MERGE_TEXT[MergePolicy.LEAD_APPROVES]!, ...(hasProjectLead(d()) ? {} : { about: NEEDS_LEAD, disabled: true }) },
                { value: 'human', ...MERGE_TEXT[MergePolicy.HUMAN_ONLY]! },
              ]}
            />
          </Show>
        </section>
      </Show>
    </section>
  );
};

// --- Preview ---------------------------------------------------------------------

const Preview: Component<{
  draft: Draft; checked: Checked; expired: boolean; accepted: string[]; teamName: string; teamProjects: number; onAccept: (what: string, on: boolean) => void;
}> = (props) => {
  const plan = () => props.checked.plan;
  const repo = () => plan().choices?.repository;
  const target = () => repo()?.publicationTarget;
  const grant = () => props.checked.access.grant;
  const gaps = createMemo(() => planGaps(props.draft, plan()));
  const widening = createMemo(() => wideningOf(plan(), props.checked.access));
  const newRemote = () => grantFor(props.draft)?.target?.case === 'newRepository';
  const publication = createMemo((): Array<[string, string]> => {
    const t = target();
    const account: Array<[string, string]> = grant() ? [['GitHub account', `${grant()!.accountLogin}, checked by Combine`]] : [];
    if (!t) {
      return [
        ...account,
        ...(newRemote() ? [['New GitHub repository', `${grant()?.target?.name}, ${visibilityName(grant()?.target?.visibility)}`] as [string, string]] : []),
        ['What leaves the fort', 'Nothing. Publishing is off.'],
      ];
    }
    return [
      ['Publishing', repo()!.publicationApprovalMode === PublicationApprovalMode.LEAD_REVIEWED
        ? 'A Lead may push branches and open pull requests after review, without asking you. You can stop this at any time.'
        : 'Only what a person approves, one change at a time.'],
      ...account,
      ...(t.forkRepoId ? [['Fork', `${t.forkName}, ${t.forkVisibility}, checked by Combine`] as [string, string]] : []),
      [t.forkRepoId ? 'Original and base branch' : 'Repository and base branch', `${t.upstreamName}, ${t.upstreamBaseRef}`],
      [t.forkRepoId ? 'Who can see the original' : 'Who can see it', t.visibility === 'public' ? 'Public: anyone' : t.visibility === 'internal' ? 'Internal: everyone in its organization' : 'Private: people with access on GitHub'],
      ['What leaves the fort', 'Commits, and the title and text of pull requests. No internal links, logs or task details.'],
    ];
  });
  const source = () => {
    const from = props.checked.access.source?.source;
    if (from) return `${from.sourceName}, ${from.visibility === RepoVisibility.PRIVATE ? 'private' : visibilityName(from.visibility)}, read as ${from.accountLogin}`;
    const s = repo()?.source;
    return s?.case === 'publicUrl' ? s.value : 'A new, empty repository';
  };
  return (
    <section class="project-stack" data-preview>
      <h2 tabindex="-1">Check before you start</h2>
      <Show when={props.expired}><Notice color="warning" name="expired">This preview is out of date. Check again before you start.</Notice></Show>
      <For each={[...plan().blockedReasons.map((b) => b.message), ...gaps()]}>{(text) => <Notice color="error" name="blocked">{text}</Notice>}</For>

      <Facts name="project" rows={[
        ['Project', `${plan().choices?.displayName} (${plan().choices?.slug})`],
        ['Team', props.teamName || plan().choices?.teamId || ''],
        ...(repo() ? [['Source', source()] as [string, string]] : []),
        ['Who can see it', audienceText(plan().audience)],
      ]} />
      <Show when={props.teamProjects > 0}>
        <Notice name="shared-team">This team has {plural(props.teamProjects, 'other project')}. Everyone in the team can see this one too.</Notice>
      </Show>

      <h3>What is set up</h3>
      <void-rows data-components>
        <For each={plan().components} keyed={(c) => c.componentId}>
          {(c) => (
            <void-row data-component={c().componentId}>
              <void-row-text class="project-component">
                <span>{c().name} <span class="project-quiet">{kindName(c().service, c().kind)}</span></span>
                <Show when={c().audience}><span data-void-type="caption">{audienceText(c().audience)}</span></Show>
                <Show when={c().dependsOn.length}>
                  <span data-void-type="caption">After: {c().dependsOn.map((id) => {
                    const other = plan().components.find((o) => o.componentId === id);
                    return other ? kindName(other.service, other.kind) + (other.kind === 'agent' ? ` ${other.name}` : '') : id;
                  }).join(', ')}</span>
                </Show>
                <Show when={c().manualAction}><span data-void-type="caption">You do this later: {c().manualAction}</span></Show>
                <For each={[...c().conflicts, ...c().blockedReasons]}>{(b) => <span class="project-blocked">{b.message}</span>}</For>
              </void-row-text>
              <void-state color={c().availability === ComponentAvailability.AVAILABLE ? 'success' : 'error'}>{availabilityText(c().availability)}</void-state>
            </void-row>
          )}
        </For>
      </void-rows>
      <Show when={plan().choices?.agents.length}><p class="project-quiet">Agents stay asleep until there is work for them.</p></Show>

      <Show when={repo()}>
        <h3>What may leave the fort</h3>
        <Facts name="publication" rows={publication()} />
        <For each={widening()}>
          {(text) => (
            <label class="project-accept">
              <input type="checkbox" checked={props.accepted.includes(text)} onChange={(e) => props.onAccept(text, e.currentTarget.checked)} />
              <span>{text} I accept this.</span>
            </label>
          )}
        </For>
        <h3>Who may merge</h3>
        <Facts name="merge" rows={[[MERGE_TEXT[repo()!.mergePolicy]?.title ?? 'Nobody', MERGE_TEXT[repo()!.mergePolicy]?.about ?? 'This policy isn’t known.']]} />
      </Show>

      <Notice name="rollback">
        If you cancel, or a step fails, imported content and anything somebody changed are never deleted. New GitHub repositories and new teams stay too.
      </Notice>
    </section>
  );
};
