import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import {
  AudienceScope, CreateImportSourceResponseSchema, EffectiveAudienceSchema, ForgeGrantAction, ForgeGrantEligibility, ForgeGrantSchema, MergePolicy,
  PlanProjectRequestSchema, PlanProjectResponseSchema, ProjectProvisioningProgressEventSchema, ProjectProvisioningRunSchema, ProvisioningRunState,
  ProvisioningStepState, PublicationApprovalMode, RepoVisibility,
} from '@workfort/proto';
import {
  applyEvent, audienceText, choicesFor, emptyDraft, grantFor, newerRun, planGaps, resourceRoute, slugify, sourceProblems, targetFor, urlProblem, wideningOf, withoutLead,
  type Draft,
} from './model';

const draft = (part: Partial<Draft> = {}): Draft =>
  ({ ...emptyDraft(), name: 'Tide Map', slug: 'tide-map', teamId: 't1', leadRole: 'rl', devRole: 'rd', templateId: 'tpl', ...part });
const FORK = { mode: 'fork', upstreamUrl: 'https://github.com/sea/map', forkUrl: 'https://github.com/ada/map' } as const;
const IMPORT = { mode: 'import', sourceUrl: 'https://github.com/ada/map' } as const;
const forkGrant = (upstreamVisibility = RepoVisibility.PUBLIC, visibility = RepoVisibility.PUBLIC) => create(ForgeGrantSchema, {
  grantId: 'g', accountId: '9', accountLogin: 'ada',
  target: { provider: 'github', forgeRepoId: '2', name: 'ada/map', visibility, defaultBranch: 'master', upstreamRepoId: '1', upstreamName: 'sea/map', upstreamVisibility, forkVerified: true },
});
const planned = (d: Draft, access = {}) => create(PlanProjectResponseSchema, {
  choices: create(PlanProjectRequestSchema, { choices: choicesFor(d, access) }).choices,
  components: [{ componentId: 'repository', kind: 'repository', canPublish: true }],
});

describe('names and addresses', () => {
  it('makes a slug that the services accept', () => {
    expect(slugify('  Café & Tide Map! ')).toBe('cafe-tide-map');
    expect(slugify(`${'a'.repeat(63)} b`)).toBe('a'.repeat(63));
  });
  it('refuses an address with credentials, or that isn’t HTTPS', () => {
    expect(urlProblem('https://github.com/ada/map')).toBe('');
    for (const bad of ['https://ada:secret@github.com/ada/map', 'https://secret@github.com/ada/map', 'http://github.com/ada/map', 'git@github.com:ada/map', 'https://github.com/ada', 'https://github.com/ada/map?token=x']) {
      expect(urlProblem(bad), bad).not.toBe('');
    }
  });
  it('asks for a token only where one is needed', () => {
    expect(sourceProblems(draft(IMPORT), false)).toEqual({});
    expect(sourceProblems(draft({ ...IMPORT, sourcePrivate: true }), false)).toHaveProperty('token');
    expect(sourceProblems(draft(FORK), false)).toHaveProperty('token');
    expect(sourceProblems(draft({ ...FORK, forkUrl: FORK.upstreamUrl }), true)).toHaveProperty('forkUrl');
  });
});

describe('publication and merge policy', () => {
  it('importing gives no access and no place to publish to', () => {
    const d = draft(IMPORT);
    expect(grantFor(d)).toBeUndefined();
    const { repository } = choicesFor(d, {});
    expect(repository).toMatchObject({ source: { case: 'publicUrl' }, forgeGrantId: '', publicationTarget: undefined, publicationApprovalMode: PublicationApprovalMode.HUMAN_EACH_CHANGE });
  });
  it('are independent: neither changes the other', () => {
    for (const publication of ['off', 'ask', 'lead'] as const) {
      for (const [merge, policy] of [['lead', MergePolicy.LEAD_APPROVES], ['human', MergePolicy.HUMAN_ONLY]] as const) {
        const { repository } = choicesFor(draft({ ...IMPORT, leadsProject: true, publication, merge }), {});
        expect(repository?.mergePolicy).toBe(policy);
        expect(repository?.publicationApprovalMode).toBe(publication === 'lead' ? PublicationApprovalMode.LEAD_REVIEWED : PublicationApprovalMode.HUMAN_EACH_CHANGE);
      }
    }
  });
  it('an ordinary project has no Lead of the project, and a person merges', () => {
    const choices = choicesFor(draft(), {});
    expect(choices.agents?.map((a) => a.isProjectLead)).toEqual([false, false]);
    expect(choices.repository?.mergePolicy).toBe(MergePolicy.HUMAN_ONLY);
  });
  it('a Lead merges only as the Lead of the project', () => {
    for (const part of [{ leadsProject: false }, { lead: false, leadsProject: true }]) {
      const d = draft({ ...IMPORT, publication: 'ask', merge: 'lead', ...part });
      expect(choicesFor(d, {}).repository?.mergePolicy).toBe(MergePolicy.HUMAN_ONLY);
      expect(grantFor(d)?.userEligibility).toBe(ForgeGrantEligibility.OWNER_ONLY);
    }
    expect(withoutLead(draft({ publication: 'lead', merge: 'lead' }))).toEqual({ publication: 'off', merge: 'human' });
    expect(withoutLead(draft({ publication: 'ask', merge: 'lead' }))).toEqual({ merge: 'human' });
  });
  it('a fork’s content comes from the original, whoever can see the fork', () => {
    for (const visibility of [RepoVisibility.PUBLIC, RepoVisibility.PRIVATE]) {
      const { repository } = choicesFor(draft(FORK), { grant: forkGrant(RepoVisibility.PUBLIC, visibility) });
      expect(repository?.source).toEqual({ case: 'publicUrl', value: FORK.upstreamUrl });
    }
    const source = create(CreateImportSourceResponseSchema, { importRef: 'imp_1' });
    expect(choicesFor(draft(FORK), { grant: forkGrant(RepoVisibility.PRIVATE), source }).repository?.source).toEqual({ case: 'importRef', value: 'imp_1' });
  });
  it('a fork never gets the right to merge, and always says that upstream decides', () => {
    const d = draft({ ...FORK, merge: 'lead' });
    expect(grantFor(d)?.allowedActions).not.toContain(ForgeGrantAction.MERGE);
    expect(grantFor(d)?.userEligibility).toBe(ForgeGrantEligibility.OWNER_ONLY);
    expect(grantFor({ ...d, publication: 'lead', leadsProject: true })?.userEligibility).toBe(ForgeGrantEligibility.PROJECT_LEADS);
    expect(choicesFor(d, { grant: forkGrant() }).repository?.mergePolicy).toBe(MergePolicy.UPSTREAM_ONLY);
  });
  it('pins a fork by what Combine verified, with the base branch of the person first', () => {
    expect(targetFor(draft(FORK), forkGrant())).toMatchObject({ upstreamRepoId: '1', forkRepoId: '2', forkVerified: true, upstreamBaseRef: 'master', forkName: 'ada/map', upstreamName: 'sea/map', visibility: 'public', publishingAccountLogin: 'ada' });
    expect(targetFor(draft({ ...FORK, baseRef: 'next' }), forkGrant())?.upstreamBaseRef).toBe('next');
  });
  it('gives no standing consent without a Lead of the project or without a board', () => {
    for (const part of [{ lead: false }, { leadsProject: false }, { board: false }] as Array<Partial<Draft>>) {
      expect(choicesFor(draft({ ...FORK, publication: 'lead', leadsProject: true, ...part }), { grant: forkGrant() }).repository?.publicationApprovalMode).toBe(PublicationApprovalMode.HUMAN_EACH_CHANGE);
    }
  });
  it('a new GitHub repository that isn’t published to can only be created and read', () => {
    expect(grantFor(draft({ remote: true, remoteOwner: 'ada' }))?.allowedActions).toEqual([ForgeGrantAction.CREATE_REPOSITORY, ForgeGrantAction.SYNC]);
  });
});

describe('the preview', () => {
  it('stops when Flow left out that an agent leads the project', () => {
    const led = draft({ leadsProject: true });
    const plan = planned(led);
    expect(planGaps(led, plan)).toEqual([]);
    plan.choices!.agents[0]!.isProjectLead = false;
    expect(planGaps(led, plan)).toHaveLength(1);
    // Flow with Proto 0.103 can set up what doesn't need such a Lead.
    expect(planGaps(draft(), plan)).toEqual([]);
  });
  it('stops when the account can’t publish to a repository that exists', () => {
    const plan = planned(draft(FORK), { grant: forkGrant() });
    expect(planGaps(draft(FORK), plan)).toEqual([]);
    plan.components[0]!.canPublish = false;
    expect(planGaps(draft(FORK), plan)[0]).toContain('ada');
  });
  it('names everything that more people will see', () => {
    const widening = (d: Draft, access: Parameters<typeof wideningOf>[1]) => wideningOf(planned(d, access), access);
    expect(widening(draft(FORK), { grant: forkGrant() })).toHaveLength(1);
    expect(widening(draft(FORK), { grant: forkGrant(RepoVisibility.PRIVATE, RepoVisibility.PRIVATE) })).toEqual([]);
    expect(widening(draft(FORK), { grant: forkGrant(RepoVisibility.PRIVATE, RepoVisibility.PUBLIC) })).toHaveLength(1);
    // A visibility that isn't known counts as wider.
    expect(widening(draft(FORK), { grant: forkGrant(RepoVisibility.UNSPECIFIED) })).toHaveLength(1);
    const source = create(CreateImportSourceResponseSchema, { importRef: 'i', source: { sourceName: 'ada/map', visibility: RepoVisibility.PRIVATE } });
    expect(widening(draft({ ...IMPORT, sourcePrivate: true }), { source })).toEqual([]);
    expect(widening(draft({ ...IMPORT, sourcePrivate: true, repoAudience: 'fort' }), { source })).toHaveLength(1);
  });
  it('never describes an unknown audience as a narrow one', () => {
    expect(audienceText(undefined)).toBe('Not known');
    expect(audienceText(create(EffectiveAudienceSchema, { scope: 99 as AudienceScope }))).toBe('Not known');
    expect(audienceText(create(EffectiveAudienceSchema, { scope: AudienceScope.TEAM, humanCount: 1, agentCount: 1200 }))).toBe('Everyone in the team: 1 person, 1,200 agents');
  });
});

describe('a run', () => {
  const run = () => create(ProjectProvisioningRunSchema, { runId: 'r', eventVersion: 3n, state: ProvisioningRunState.RUNNING, steps: [{ stepId: 'a' }, { stepId: 'b' }] });
  const event = (eventVersion: bigint, stepId = 'b') => create(ProjectProvisioningProgressEventSchema, {
    runId: 'r', eventVersion, state: ProvisioningRunState.PARTIAL, changedSteps: [{ stepId, state: ProvisioningStepState.SUCCEEDED }],
  });
  it('takes the next event, ignores old ones and notices a missing one', () => {
    const before = run();
    expect(applyEvent(before, event(3n))).toBe(before);
    const after = applyEvent(before, event(4n));
    expect(after).toMatchObject({ eventVersion: 4n, state: ProvisioningRunState.PARTIAL, steps: [{ stepId: 'a' }, { stepId: 'b', state: ProvisioningStepState.SUCCEEDED }] });
    expect(applyEvent(before, event(5n))).toBe('missed');
    expect(applyEvent(before, event(4n, 'new'))).toBe('missed');
  });
  it('doesn’t go back to an older reading', () => {
    const now = run();
    expect(newerRun(now, { ...now, eventVersion: 2n })).toBe(now);
    expect(newerRun(now, { ...now, runId: 'other', eventVersion: 1n }).runId).toBe('other');
  });
  it('links to the channel, the repository and the board', () => {
    const route = (service: string, kind: string, id: string, name: string) => resourceRoute({ service, kind, id, name });
    expect(route('sharkfin', 'channel', 'u-1', 'x')).toBe('/chat?channel=u-1');
    expect(route('combine', 'repository', 'r', 'a/b c')).toBe('/combine/repos/a/b%20c');
    expect(route('flow', 'board', 'ins_1', 'x')).toBe('/flow/work-items?view=board&instance_id=ins_1');
    expect(route('hive', 'agent', 'a', 'a')).toBeUndefined();
  });
});
