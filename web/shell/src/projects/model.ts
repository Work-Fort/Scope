// SPDX-License-Identifier: Apache-2.0
/** What the person chose, what Combine verified, and how a run goes on. No requests here. */
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  AudienceScope, ComponentAvailability, ForgeGrantAction, ForgeGrantEligibility, MergePolicy, ProvisioningRunState,
  ProvisioningStepState, PublicationApprovalMode, RepoVisibility, RetentionReason,
  type CreateForgeGrantRequestSchema, type CreateImportSourceResponse, type EffectiveAudience, type ForgeGrant,
  type PlanProjectRequestSchema, type PlanProjectResponse, type ProjectProvisioningProgressEvent, type ProjectProvisioningRun,
  type ProvisionedResource, type PublicationTarget,
} from '@workfort/proto';

// --- The choices --------------------------------------------------------------

export type Mode = 'new' | 'import' | 'fork';
/** `ask`: a person approves each change. `lead`: standing consent. */
export type Publication = 'off' | 'ask' | 'lead';
export type RepoAudience = 'team' | 'fort';
export type ChannelAudience = 'members' | 'team' | 'fort';

export interface Draft {
  mode: Mode;
  /** `new`: also create the repository on GitHub. */
  remote: boolean;
  remoteOwner: string;
  remoteVisibility: 'private' | 'public';
  /** `import`: the repository, and whether reading it needs a token. */
  sourceUrl: string;
  sourcePrivate: boolean;
  /** `fork` */
  upstreamUrl: string;
  forkUrl: string;
  /** Empty: the upstream's default branch. */
  baseRef: string;
  name: string;
  slug: string;
  /** The person wrote the slug, so the name no longer changes it. */
  slugEdited: boolean;
  teamId: string;
  repository: boolean;
  repoAudience: RepoAudience;
  channel: boolean;
  channelAudience: ChannelAudience;
  board: boolean;
  templateId: string;
  lead: boolean;
  leadRole: string;
  /** Hive's explicit assignment. A role or a name never stands for it. Off at first: Flow needs Proto 0.104 for it. */
  leadsProject: boolean;
  dev: boolean;
  devRole: string;
  publication: Publication;
  merge: 'lead' | 'human';
}

export const emptyDraft = (): Draft => ({
  mode: 'new', remote: false, remoteOwner: '', remoteVisibility: 'private', sourceUrl: '', sourcePrivate: false,
  upstreamUrl: '', forkUrl: '', baseRef: '', name: '', slug: '', slugEdited: false, teamId: '',
  repository: true, repoAudience: 'team', channel: true, channelAudience: 'team', board: true, templateId: '',
  lead: true, leadRole: '', leadsProject: false, dev: true, devRole: '', publication: 'off', merge: 'human',
});

/** The part of the draft that decides which access Combine needs. */
export const hasRepository = (d: Draft) => d.mode !== 'new' || d.repository;
export const wantsRemote = (d: Draft) => d.mode === 'new' && d.repository && d.remote;
/** A fork always has a place to publish to. A managed repository only once the person opted in. */
export const publishes = (d: Draft) => d.mode === 'fork' || (canPublishFrom(d) && d.publication !== 'off');
export const canPublishFrom = (d: Draft) => d.board && (d.mode !== 'new' || wantsRemote(d));
export const hasProjectLead = (d: Draft) => d.lead && d.leadsProject;
/** Standing consent is for a Lead of the project, on a board. */
export const standingConsent = (d: Draft) => canPublishFrom(d) && d.publication === 'lead' && hasProjectLead(d);
/** Without a Lead of the project, only a person merges. */
export const leadMerges = (d: Draft) => d.mode !== 'fork' && d.merge === 'lead' && hasProjectLead(d);
/** What is no longer possible once the project has no Lead. */
export const withoutLead = (d: Draft): Partial<Draft> => ({ merge: 'human', ...(d.publication === 'lead' ? { publication: 'off' } : {}) });

const SLUG = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
export const slugify = (name: string) =>
  name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '');

/** An HTTPS address without credentials, as the services require. */
export function urlProblem(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return 'Enter the full address, for example https://github.com/owner/repo.';
  }
  if (url.username || url.password) return 'Remove the user name or token from the address. Enter the token in its own field.';
  if (url.protocol !== 'https:') return 'Use an address that starts with https://.';
  if (url.search || url.hash) return 'Remove everything after the repository’s name.';
  return url.pathname.split('/').filter(Boolean).length < 2 ? 'The address needs an owner and a repository.' : '';
}
export const repoName = (url: string) => {
  try {
    return new URL(url.trim()).pathname.split('/').filter(Boolean).at(-1)?.replace(/\.git$/, '') ?? '';
  } catch {
    return '';
  }
};

export type Problems = Partial<Record<keyof Draft | 'token', string>>;
export function sourceProblems(d: Draft, hasToken: boolean): Problems {
  const out: Problems = {};
  if (d.mode === 'import') {
    const bad = urlProblem(d.sourceUrl);
    if (bad) out.sourceUrl = bad;
  }
  if (d.mode === 'fork') {
    const [upstream, fork] = [urlProblem(d.upstreamUrl), urlProblem(d.forkUrl)];
    if (upstream) out.upstreamUrl = upstream;
    if (fork) out.forkUrl = fork;
    else if (d.forkUrl.trim() === d.upstreamUrl.trim()) out.forkUrl = 'The fork is another repository than the original.';
  }
  if (d.mode === 'new' && d.remote && !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(d.remoteOwner.trim())) {
    out.remoteOwner = 'Enter the GitHub account or organization that will own it.';
  }
  const asks = d.mode === 'fork' || (d.mode === 'import' && d.sourcePrivate) || (d.mode === 'new' && d.remote);
  if (asks && !hasToken) out.token = 'Enter a token.';
  return out;
}
export function projectProblems(d: Draft): Problems {
  return {
    ...(d.name.trim() ? {} : { name: 'Enter a name.' }),
    ...(SLUG.test(d.slug) ? {} : { slug: 'Use 1 to 64 lowercase letters, digits and inner hyphens.' }),
    ...(d.teamId ? {} : { teamId: 'Choose a team.' }),
  };
}
export function componentProblems(d: Draft, hasToken: boolean): Problems {
  return {
    ...(d.board && !d.templateId ? { templateId: 'Choose a workflow.' } : {}),
    ...(d.lead && !d.leadRole ? { leadRole: 'Choose a role.' } : {}),
    ...(d.dev && !d.devRole ? { devRole: 'Choose a role.' } : {}),
    ...(d.mode === 'import' && publishes(d) && !hasToken ? { token: 'Enter a token that may write to this repository.' } : {}),
  };
}

// --- Access to the forge ------------------------------------------------------

type GrantInit = Omit<MessageInitShape<typeof CreateForgeGrantRequestSchema>, '$typeName' | 'token' | 'idempotencyKey'>;

/** The access that the choices need, and no more. Undefined when they need none. */
export function grantFor(d: Draft): GrantInit | undefined {
  const { SYNC, PUSH_BRANCH, OPEN_PULL_REQUEST, MERGE, CREATE_REPOSITORY } = ForgeGrantAction;
  if (!hasRepository(d)) return undefined;
  if (d.mode === 'fork') {
    return {
      teamId: d.teamId,
      target: { case: 'fork', value: { upstreamUrl: d.upstreamUrl.trim(), forkUrl: d.forkUrl.trim() } },
      allowedActions: [SYNC, PUSH_BRANCH, OPEN_PULL_REQUEST],
      userEligibility: standingConsent(d) ? ForgeGrantEligibility.PROJECT_LEADS : ForgeGrantEligibility.OWNER_ONLY,
    };
  }
  const write = publishes(d) ? [PUSH_BRANCH, OPEN_PULL_REQUEST, MERGE] : [];
  // A Lead that merges, merges on the forge too.
  const leads = standingConsent(d) || (publishes(d) && leadMerges(d));
  const userEligibility = leads ? ForgeGrantEligibility.PROJECT_LEADS : ForgeGrantEligibility.OWNER_ONLY;
  if (wantsRemote(d)) {
    return {
      teamId: d.teamId,
      target: {
        case: 'newRepository',
        value: {
          forgeUrl: 'https://github.com', namespace: d.remoteOwner.trim(), name: d.slug,
          visibility: d.remoteVisibility === 'public' ? RepoVisibility.PUBLIC : RepoVisibility.PRIVATE,
        },
      },
      allowedActions: [CREATE_REPOSITORY, SYNC, ...write],
      userEligibility,
    };
  }
  if (d.mode === 'import' && publishes(d)) {
    return { teamId: d.teamId, target: { case: 'repositoryUrl', value: d.sourceUrl.trim() }, allowedActions: [SYNC, ...write], userEligibility };
  }
  return undefined;
}

/** What Combine verified for the choices. Never a token. */
export interface Access {
  source?: CreateImportSourceResponse;
  grant?: ForgeGrant;
}

const VISIBILITY: Partial<Record<RepoVisibility, string>> = {
  [RepoVisibility.PRIVATE]: 'private', [RepoVisibility.INTERNAL]: 'internal', [RepoVisibility.PUBLIC]: 'public',
};
export const visibilityName = (v: RepoVisibility | undefined) => (v === undefined ? '' : VISIBILITY[v] ?? '');

export function targetFor(d: Draft, grant: ForgeGrant | undefined): Omit<PublicationTarget, '$typeName' | '$unknown'> | undefined {
  const t = grant?.target;
  if (!grant || !t || !publishes(d)) return undefined;
  const fork = d.mode === 'fork';
  return {
    provider: t.provider,
    upstreamRepoId: fork ? t.upstreamRepoId : t.forgeRepoId,
    forkRepoId: fork ? t.forgeRepoId : '',
    forkVerified: fork && t.forkVerified,
    upstreamBaseRef: (fork && d.baseRef.trim()) || t.defaultBranch || 'main',
    publishingAccountId: grant.accountId,
    publishingAccountLogin: grant.accountLogin,
    visibility: visibilityName(fork ? t.upstreamVisibility : t.visibility),
    upstreamName: fork ? t.upstreamName : t.name,
    forkName: fork ? t.name : '',
    forkVisibility: fork ? visibilityName(t.visibility) : '',
  };
}

// --- The request for a plan ---------------------------------------------------

type ChoicesInit = NonNullable<MessageInitShape<typeof PlanProjectRequestSchema>['choices']>;

const REPO_SCOPE = { team: AudienceScope.TEAM, fort: AudienceScope.FORT } as const;
const CHANNEL_SCOPE = { members: AudienceScope.MEMBERS, team: AudienceScope.TEAM, fort: AudienceScope.FORT } as const;

export const agentsOf = (d: Draft) => [
  ...(d.lead ? [{ agentId: `${d.slug}-lead`, name: `${d.slug}-lead`, roleId: d.leadRole, isProjectLead: d.leadsProject }] : []),
  ...(d.dev ? [{ agentId: `${d.slug}-dev`, name: `${d.slug}-dev`, roleId: d.devRole, isProjectLead: false }] : []),
];

export function choicesFor(d: Draft, access: Access): ChoicesInit {
  const agents = agentsOf(d);
  const source = (): NonNullable<ChoicesInit['repository']>['source'] => {
    if (access.source) return { case: 'importRef', value: access.source.importRef };
    if (d.mode === 'new') return { case: 'empty', value: { upstream: wantsRemote(d) ? `${d.remoteOwner.trim()}/${d.slug}` : '' } };
    return { case: 'publicUrl', value: (d.mode === 'fork' ? d.upstreamUrl : d.sourceUrl).trim() };
  };
  return {
    teamId: d.teamId,
    displayName: d.name.trim(),
    slug: d.slug,
    ...(hasRepository(d) ? {
      repository: {
        name: d.slug,
        source: source(),
        audience: REPO_SCOPE[d.repoAudience],
        mergePolicy: d.mode === 'fork' ? MergePolicy.UPSTREAM_ONLY : leadMerges(d) ? MergePolicy.LEAD_APPROVES : MergePolicy.HUMAN_ONLY,
        publicationTarget: targetFor(d, access.grant),
        publicationApprovalMode: standingConsent(d) ? PublicationApprovalMode.LEAD_REVIEWED : PublicationApprovalMode.HUMAN_EACH_CHANGE,
        forgeGrantId: access.grant?.grantId ?? '',
      },
    } : {}),
    ...(d.channel ? {
      channel: {
        name: d.slug, handle: d.slug, audience: CHANNEL_SCOPE[d.channelAudience],
        members: d.channelAudience === 'members' ? agents.map((a) => a.agentId) : [],
      },
    } : {}),
    ...(d.board ? { board: { name: d.name.trim(), templateId: d.templateId } } : {}),
    agents,
  };
}

// --- The preview --------------------------------------------------------------

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

const SCOPE: Partial<Record<AudienceScope, string>> = {
  [AudienceScope.MEMBERS]: 'Only named members', [AudienceScope.TEAM]: 'Everyone in the team',
  [AudienceScope.FORT]: 'Everyone in this fort', [AudienceScope.PUBLIC]: 'Anyone, without signing in',
};
/** Who can see something. An audience that isn't known is never described as a narrow one. */
export function audienceText(a: EffectiveAudience | undefined): string {
  const scope = a && SCOPE[a.scope];
  if (!a || !scope) return 'Not known';
  const counts = a.humanCount || a.agentCount ? `: ${plural(a.humanCount, 'person', 'people')}, ${plural(a.agentCount, 'agent')}` : '';
  return `${scope}${counts}`;
}

const AVAILABILITY: Partial<Record<ComponentAvailability, string>> = {
  [ComponentAvailability.AVAILABLE]: 'Ready', [ComponentAvailability.UNAVAILABLE]: 'Not reachable',
  [ComponentAvailability.UNSUPPORTED]: 'Not supported', [ComponentAvailability.BLOCKED]: 'Blocked',
};
export const availabilityText = (a: ComponentAvailability) => AVAILABILITY[a] ?? 'Blocked';

export const KINDS: Record<string, string> = {
  project: 'Project', repository: 'Repository', channel: 'Channel', board: 'Board', agent: 'Agent', agent_runtime: 'Agent’s drives',
};
export const kindName = (service: string, kind: string) =>
  service === 'flow' && kind === 'project' ? 'Project in Flow' : KINDS[kind] ?? kind;

/** Reasons not to start that Flow can't know: it left out a choice, or the account can't write. */
export function planGaps(d: Draft, plan: PlanProjectResponse): string[] {
  const out: string[] = [];
  const planned = plan.choices?.agents ?? [];
  if (agentsOf(d).some((a) => a.isProjectLead && !planned.some((p) => p.agentId === a.agentId && p.isProjectLead))) {
    out.push('This fort can’t make an agent the Lead of a project yet. Turn off “Lead of this project”, or update Flow.');
  }
  const target = plan.choices?.repository?.publicationTarget;
  const repo = plan.components.find((c) => c.kind === 'repository');
  // A repository that the setup creates has no ID yet, so nobody can write to it now.
  if (target?.upstreamRepoId && repo && !repo.canPublish) {
    out.push(`The account ${target.publishingAccountLogin} can’t publish to ${target.forkName || target.upstreamName}.`);
  }
  if (target?.forkRepoId && !target.forkVerified) out.push('Combine couldn’t verify that this is a fork of the original repository.');
  return out;
}

/** What becomes visible to more people than now. The person accepts each of them. */
export function wideningOf(plan: PlanProjectResponse, access: Access): string[] {
  const out: string[] = [];
  const repo = plan.choices?.repository;
  if (!repo) return out;
  const t = repo.publicationTarget;
  if (t && t.visibility !== 'private') {
    out.push(t.visibility === 'public'
      ? `${t.upstreamName} is public. Anyone can see the commits and pull requests that are published there.`
      : `More people than this fort can see ${t.upstreamName}, and the commits and pull requests that are published there.`);
  }
  if (t?.forkRepoId && t.forkVisibility !== 'private' && t.visibility === 'private') {
    out.push(`The fork ${t.forkName} can be seen by more people than the original.`);
  }
  if (access.source?.source?.visibility === RepoVisibility.PRIVATE && repo.audience !== AudienceScope.TEAM) {
    out.push(`${access.source.source.sourceName} is private. Its content will be visible to everyone in this fort.`);
  }
  return out;
}

export const MERGE_TEXT: Partial<Record<MergePolicy, { title: string; about: string }>> = {
  [MergePolicy.LEAD_APPROVES]: { title: 'Lead merges approved green PRs', about: 'After review, and once the required checks passed.' },
  [MergePolicy.HUMAN_ONLY]: { title: 'Human approves merge to trunk', about: 'Agents never merge. A person starts every merge.' },
  [MergePolicy.UPSTREAM_ONLY]: { title: 'Upstream maintainers decide', about: 'Nobody in this fort can merge into the original repository.' },
};

// --- A run --------------------------------------------------------------------

export const FINAL: ReadonlySet<ProvisioningRunState> = new Set([
  ProvisioningRunState.SUCCEEDED, ProvisioningRunState.FAILED, ProvisioningRunState.CANCELLED,
]);
export const isFinal = (run: ProjectProvisioningRun) => FINAL.has(run.state);

type Color = 'default' | 'success' | 'info' | 'warning' | 'error';
export interface Shown { text: string; color: Color; pulse?: boolean }

const RUN: Partial<Record<ProvisioningRunState, Shown>> = {
  [ProvisioningRunState.PENDING]: { text: 'Starting', color: 'info', pulse: true },
  [ProvisioningRunState.RUNNING]: { text: 'Setting up', color: 'info', pulse: true },
  [ProvisioningRunState.WAITING_FOR_USER]: { text: 'Waiting for you', color: 'warning' },
  [ProvisioningRunState.PARTIAL]: { text: 'Partly done', color: 'warning' },
  [ProvisioningRunState.CANCEL_REQUESTED]: { text: 'Cancelling', color: 'info', pulse: true },
  [ProvisioningRunState.SUCCEEDED]: { text: 'Done', color: 'success' },
  [ProvisioningRunState.FAILED]: { text: 'Failed', color: 'error' },
  [ProvisioningRunState.CANCELLED]: { text: 'Cancelled', color: 'default' },
};
export const runState = (s: ProvisioningRunState): Shown => RUN[s] ?? { text: 'Not known', color: 'default' };

const STEP: Partial<Record<ProvisioningStepState, Shown>> = {
  [ProvisioningStepState.PENDING]: { text: 'Not started', color: 'default' },
  [ProvisioningStepState.RUNNING]: { text: 'Working', color: 'info', pulse: true },
  [ProvisioningStepState.SUCCEEDED]: { text: 'Done', color: 'success' },
  [ProvisioningStepState.FAILED_RETRYABLE]: { text: 'Failed', color: 'error' },
  [ProvisioningStepState.FAILED_PERMANENT]: { text: 'Failed for good', color: 'error' },
  [ProvisioningStepState.UNKNOWN_OUTCOME]: { text: 'Checking what happened', color: 'warning', pulse: true },
  [ProvisioningStepState.CANCELLED]: { text: 'Cancelled', color: 'default' },
  [ProvisioningStepState.WAITING_FOR_USER]: { text: 'Waiting for you', color: 'warning' },
};
export const stepState = (s: ProvisioningStepState): Shown => STEP[s] ?? { text: 'Not known', color: 'default' };

const KEPT: Partial<Record<RetentionReason, string>> = {
  [RetentionReason.CHANGED]: 'It changed since the setup made it.',
  [RetentionReason.IN_USE]: 'It is or was in use.',
  [RetentionReason.CLEANUP_UNSUPPORTED]: 'The service can’t remove it safely.',
  [RetentionReason.NEVER_REMOVED]: 'A setup never removes this.',
  [RetentionReason.OUTCOME_UNKNOWN]: 'It isn’t known whether it exists.',
  [RetentionReason.REVOCATION_UNCONFIRMED]: 'Its credential may still work.',
  [RetentionReason.NOT_AUTHORIZED]: 'You may no longer remove it.',
};
export const keptText = (r: RetentionReason) => KEPT[r] ?? 'It was kept.';

/** The newer of two readings of one run: an answer can arrive after a later event. */
export const newerRun = (now: ProjectProvisioningRun | undefined, next: ProjectProvisioningRun): ProjectProvisioningRun =>
  now && now.runId === next.runId && now.eventVersion > next.eventVersion ? now : next;

/** The run after an event; `missed` when one before it is missing, so the run has to be read again. */
export function applyEvent(run: ProjectProvisioningRun, e: ProjectProvisioningProgressEvent): ProjectProvisioningRun | 'missed' {
  if (e.runId !== run.runId || e.eventVersion <= run.eventVersion) return run;
  if (e.eventVersion > run.eventVersion + 1n || e.changedSteps.some((s) => !run.steps.some((r) => r.stepId === s.stepId))) return 'missed';
  return {
    ...run,
    state: e.state,
    steps: run.steps.map((s) => e.changedSteps.find((c) => c.stepId === s.stepId) ?? s),
    retained: e.retained,
    waitingReason: e.waitingReason,
    eventVersion: e.eventVersion,
    updatedAt: e.occurredAt ?? run.updatedAt,
  };
}

export const resourceOf = (run: ProjectProvisioningRun, service: string, kind: string): ProvisionedResource | undefined =>
  run.steps.flatMap((s) => s.resources).find((r) => r.service === service && r.kind === kind);

/** Where the shell opens a resource. Built from its ID, since the services' own links are for outside the shell. */
export function resourceRoute(r: Pick<ProvisionedResource, 'service' | 'kind' | 'id' | 'name'>): string | undefined {
  switch (`${r.service}/${r.kind}`) {
    case 'sharkfin/channel': return `/chat?channel=${encodeURIComponent(r.id)}`;
    case 'combine/repository': return `/combine/repos/${r.name.split('/').map(encodeURIComponent).join('/')}`;
    case 'flow/board': return `/flow/work-items?view=board&instance_id=${encodeURIComponent(r.id)}`;
    default: return undefined;
  }
}
