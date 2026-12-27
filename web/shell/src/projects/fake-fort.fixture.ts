// SPDX-License-Identifier: Apache-2.0
/**
 * Flow, Hive and Combine as far as setting up a project needs them, for the unit
 * and the browser tests. Requests and answers go through the Proto types, so a
 * field that isn't in the contract fails here.
 */
import { create, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import {
  AudienceScope, CancelProjectProvisioningRequestSchema, CancelProjectProvisioningResponseSchema, ComponentAvailability,
  ConfirmProjectStepRequestSchema, ConfirmProjectStepResponseSchema, CreateForgeGrantRequestSchema, CreateForgeGrantResponseSchema,
  CreateImportSourceRequestSchema, CreateImportSourceResponseSchema, ForgeGrantState, fromWireJson, GetProjectProvisioningResponseSchema,
  InstanceMergePolicySchema, ListProjectProvisioningsResponseSchema, ListWorkflowTemplatesResponseSchema, MergePolicy, PlanProjectRequestSchema,
  PlanProjectResponseSchema, ProjectProvisioningProgressEventSchema, ProjectProvisioningRunSchema, ProvisioningErrorCode, ProvisioningErrorSchema,
  ProvisioningRunState, ProvisioningStepState, ProvisionTeamRequestSchema, ProvisionTeamResponseSchema, PublicationApprovalMode,
  PublicationPolicySchema, RefreshProjectStepConfirmationRequestSchema, RefreshProjectStepConfirmationResponseSchema, RepoVisibility,
  RetentionReason, RetryProjectStepRequestSchema, RetryProjectStepResponseSchema, RevokeForgeGrantRequestSchema, RevokeForgeGrantResponseSchema,
  RevokePublicationConsentRequestSchema, StartProjectProvisioningRequestSchema, StartProjectProvisioningResponseSchema, TeamDirectorySchema,
  toWireJson, type PlanProjectResponse, type ProjectProvisioningRun, type PublicationPolicy,
} from '@workfort/proto';

export interface Answer { status: number; body: unknown }
export interface Call { method: string; path: string; body: any }

const { SUCCEEDED, RUNNING, PENDING, FAILED_RETRYABLE, WAITING_FOR_USER, CANCELLED } = ProvisioningStepState;
const answer = <S extends DescMessage>(schema: S, init: MessageInitShape<S>, status = 200): Answer =>
  ({ status, body: toWireJson(schema, create(schema, init)) });
export const refuse = (status: number, code: ProvisioningErrorCode, message: string): Answer =>
  answer(ProvisioningErrorSchema, { code, message }, status);

export const TOKEN = 'ghp_e2e-SECRET-51c0';

export class FakeFort {
  calls: Call[] = [];
  runs: ProjectProvisioningRun[] = [];
  policy: PublicationPolicy = create(PublicationPolicySchema, { approvalMode: PublicationApprovalMode.HUMAN_EACH_CHANGE });
  merge = MergePolicy.HUMAN_ONLY;
  /** Answers instead of the usual ones, by `METHOD path`. */
  override: Record<string, (call: Call) => Answer | undefined> = {};
  /** Changes the plan before it is sent. */
  onPlan: (plan: PlanProjectResponse) => void = () => {};
  teams = Array.from({ length: 1200 }, (_, i) => ({ id: `team-${i}`, slug: `team-${i}`, displayName: i === 0 ? 'Platform' : `Team ${i}`, projects: i === 0 ? 2 : 0 }));
  visibility = { upstream: RepoVisibility.PUBLIC, fork: RepoVisibility.PUBLIC, managed: RepoVisibility.PRIVATE };
  private plans = new Map<string, PlanProjectResponse>();
  private next = 1;

  /** `path` is what follows `/forts/<fort>/api`. Undefined: not one of these routes. */
  handle(method: string, path: string, query: URLSearchParams, body: unknown): Answer | undefined {
    const call: Call = { method, path, body };
    if (!/^\/(flow|hive|combine)\//.test(path)) return undefined;
    this.calls.push(call);
    const special = this.override[`${method} ${path}`]?.(call);
    return special ?? this.usual(call, query);
  }
  sent(method: string, path: string): any[] {
    return this.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);
  }

  private usual({ method, path, body }: Call, query: URLSearchParams): Answer | undefined {
    const read = <S extends DescMessage>(schema: S) => fromWireJson(schema, body as any);
    const run = this.runs.find((r) => path.startsWith(`/flow/v1/project-provisionings/${r.runId}`));
    const step = run?.steps.find((s) => path.includes(`/steps/${s.stepId}/`));
    switch (`${method} ${run ? path.replace(run.runId, ':run').replace(step ? `/${step.stepId}/` : '\n', '/:step/') : path}`) {
      case 'GET /hive/v1/directory/teams':
        return answer(TeamDirectorySchema, {
          etag: '1',
          teams: this.teams.map((t) => ({ ...t, projects: Array.from({ length: t.projects }, (_, i) => ({ id: `p${i}`, name: `p${i}` })), members: [{ kind: 'user', principal: 'ada', username: 'ada' }] })),
        });
      case 'GET /hive/v1/roles':
        return { status: 200, body: [{ ID: 'role-lead', Name: 'Project Lead' }, { ID: 'role-dev', Name: 'Developer' }] };
      case 'POST /hive/v1/provisioning/teams': {
        const { team } = read(ProvisionTeamRequestSchema);
        this.teams.push({ id: 'team-new', slug: 'new', displayName: team!.displayName, projects: 0 });
        return answer(ProvisionTeamResponseSchema, { team: { id: 'team-new', name: team!.name, slug: 'new', displayName: team!.displayName } }, 201);
      }
      case 'GET /flow/v1/templates':
        return { status: 200, body: (toWireJson(ListWorkflowTemplatesResponseSchema, create(ListWorkflowTemplatesResponseSchema, {
          templates: [{ id: 'tpl_a', key: 'access-request', name: 'Access requests' }, { id: 'tpl_b', key: 'dual-forge-sdlc', name: 'Software development' }],
        })) as any).templates };
      case 'POST /combine/api/v1/import-sources': {
        const { sourceUrl } = read(CreateImportSourceRequestSchema);
        return answer(CreateImportSourceResponseSchema, {
          importRef: `imp_${this.next++}`, expiresAt: timestampFromMs(Date.now() + 3_600_000),
          source: { provider: 'github', sourceRepoId: '77', sourceName: new URL(sourceUrl).pathname.slice(1), visibility: RepoVisibility.PRIVATE, accountId: '9', accountLogin: 'ada-gh', canPublish: true, defaultBranch: 'main' },
        }, 201);
      }
      case 'POST /combine/api/v1/forge-grants': {
        const r = read(CreateForgeGrantRequestSchema);
        const name = (url: string) => new URL(url).pathname.slice(1);
        const target = r.target.case === 'fork' ? {
          provider: 'github', forgeRepoId: '202', name: name(r.target.value.forkUrl), visibility: this.visibility.fork, defaultBranch: 'main',
          upstreamRepoId: '101', upstreamName: name(r.target.value.upstreamUrl), upstreamVisibility: this.visibility.upstream, forkVerified: true,
        } : r.target.case === 'newRepository' ? {
          provider: 'github', name: `${r.target.value.namespace}/${r.target.value.name}`, visibility: r.target.value.visibility,
        } : { provider: 'github', forgeRepoId: '303', name: name(r.target.value as string), visibility: this.visibility.managed, defaultBranch: 'main' };
        return answer(CreateForgeGrantResponseSchema, { grant: {
          grantId: `grant_${this.next++}`, accountId: '9', accountLogin: 'ada-gh', teamId: r.teamId, target, allowedActions: r.allowedActions,
          userEligibility: r.userEligibility, state: ForgeGrantState.PENDING, pendingUntil: timestampFromMs(Date.now() + 3_600_000), revision: 1n,
        } }, 201);
      }
      case 'POST /flow/v1/project-plans': return this.plan(read(PlanProjectRequestSchema));
      case 'POST /flow/v1/project-provisionings': {
        const { planId, clientRequestId } = read(StartProjectProvisioningRequestSchema);
        const before = this.runs.find((r) => r.clientRequestId === clientRequestId);
        const started = before ?? this.start(planId, clientRequestId);
        return answer(StartProjectProvisioningResponseSchema, { run: started }, before ? 200 : 201);
      }
      case 'GET /flow/v1/project-provisionings': {
        const open = this.runs.filter((r) => query.get('active_only') !== 'true' || ![6, 7, 8].includes(r.state));
        return answer(ListProjectProvisioningsResponseSchema, { runs: open });
      }
      case 'GET /flow/v1/project-provisionings/:run': return answer(GetProjectProvisioningResponseSchema, { run });
      case 'POST /flow/v1/project-provisionings/:run/steps/:step/retry':
        read(RetryProjectStepRequestSchema);
        this.set(run!, { [step!.stepId]: RUNNING }, ProvisioningRunState.RUNNING);
        return answer(RetryProjectStepResponseSchema, { run });
      case 'POST /flow/v1/project-provisionings/:run/steps/:step/confirmation': {
        const { proposedInputs } = read(RefreshProjectStepConfirmationRequestSchema);
        return answer(RefreshProjectStepConfirmationResponseSchema, { confirmation: {
          confirmationId: `conf_${this.next++}`, runId: run!.runId, stepId: step!.stepId, stepRevision: step!.revision,
          proposedInputs: proposedInputs ?? { audience: AudienceScope.TEAM }, audience: { scope: AudienceScope.TEAM, digest: 'd2', humanCount: 5, agentCount: 2 },
        } }, 201);
      }
      case 'POST /flow/v1/project-provisionings/:run/steps/:step/confirm':
        read(ConfirmProjectStepRequestSchema);
        run!.waitingReason = '';
        this.set(run!, { [step!.stepId]: RUNNING }, ProvisioningRunState.RUNNING);
        return answer(ConfirmProjectStepResponseSchema, { run });
      case 'POST /flow/v1/project-provisionings/:run/cancel':
        read(CancelProjectProvisioningRequestSchema);
        run!.retained = [create(ProjectProvisioningRunSchema, { retained: [{ service: 'combine', kind: 'repository', id: 'r1', name: 'tide-map', reason: RetentionReason.NEVER_REMOVED }] }).retained[0]!];
        this.set(run!, Object.fromEntries(run!.steps.filter((s) => s.state !== SUCCEEDED).map((s) => [s.stepId, CANCELLED])), ProvisioningRunState.CANCELLED);
        return answer(CancelProjectProvisioningResponseSchema, { run });
      case 'GET /flow/v1/instances/ins_1/publication-policy': return answer(PublicationPolicySchema, this.policy);
      case 'GET /flow/v1/instances/ins_1/merge-policy': return answer(InstanceMergePolicySchema, { mergePolicy: this.merge, revision: 1n });
      case 'POST /flow/v1/instances/ins_1/publication-policy/revoke':
        read(RevokePublicationConsentRequestSchema);
        this.policy.approvalMode = PublicationApprovalMode.HUMAN_EACH_CHANGE;
        this.policy.consentRevokedAt = timestampFromMs(Date.now());
        return answer(PublicationPolicySchema, this.policy);
    }
    if (method === 'POST' && /^\/combine\/api\/v1\/forge-grants\/[^/]+\/revoke$/.test(path)) {
      read(RevokeForgeGrantRequestSchema);
      return answer(RevokeForgeGrantResponseSchema, {});
    }
    if (method === 'DELETE' && path.startsWith('/combine/api/v1/import-sources/')) return { status: 200, body: {} };
    return undefined;
  }

  private plan({ choices }: { choices?: PlanProjectResponse['choices'] }): Answer {
    const c = choices!;
    const audience = (scope = AudienceScope.TEAM) => ({ scope, digest: `d${scope}`, humanCount: scope === AudienceScope.MEMBERS ? 1 : 4, agentCount: c.agents.length });
    const part = (componentId: string, service: string, kind: string, name: string, dependsOn: string[], extra = {}) =>
      ({ componentId, service, kind, name, dependsOn, availability: ComponentAvailability.AVAILABLE, ...extra });
    const agents = c.agents.map((a) => `agent-${a.agentId}`);
    const plan = create(PlanProjectResponseSchema, {
      planId: `plan_${this.next++}`, expiresAt: timestampFromMs(Date.now() + 900_000), choices: c, canStart: true, audience: audience(),
      components: [
        part('project', 'hive', 'project', c.slug, [], { audience: audience() }),
        ...c.agents.map((a) => part(`agent-${a.agentId}`, 'hive', 'agent', a.name, ['project'])),
        ...(c.repository ? [part('repository', 'combine', 'repository', c.repository.name, ['project', ...agents], { audience: audience(c.repository.audience), canPublish: !!c.repository.forgeGrantId })] : []),
        ...(c.channel ? [part('channel', 'sharkfin', 'channel', c.channel.name, ['project', ...agents], { audience: audience(c.channel.audience) })] : []),
        ...(c.board ? [part('board', 'flow', 'board', c.board.name, c.repository ? ['repository'] : ['project'])] : []),
      ],
    });
    this.onPlan(plan);
    this.plans.set(plan.planId, plan);
    return answer(PlanProjectResponseSchema, plan, 201);
  }

  private start(planId: string, clientRequestId: string): ProjectProvisioningRun {
    const plan = this.plans.get(planId)!;
    const run = create(ProjectProvisioningRunSchema, {
      runId: `run_${this.next++}`, planId, clientRequestId, teamId: plan.choices!.teamId, displayName: plan.choices!.displayName,
      state: ProvisioningRunState.RUNNING, eventVersion: 1n, createdAt: timestampFromMs(Date.now()),
      steps: plan.components.map((c, i) => ({ stepId: c.componentId, service: c.service, kind: c.kind, title: c.name, state: i ? PENDING : RUNNING, attempt: i ? 0 : 1, dependsOn: c.dependsOn, revision: 1n })),
    });
    this.runs.unshift(run);
    return run;
  }

  /** Changes a run and gives the frame that Flow would send. */
  set(run: ProjectProvisioningRun, steps: Record<string, ProvisioningStepState>, state = run.state): unknown {
    const RESOURCES: Record<string, { id: string }> = { channel: { id: '0b9c7a52-7e0e-4c5c-9d5f-2f0a5f6f1c11' }, repository: { id: 'r1' }, board: { id: 'ins_1' }, project: { id: 'p1' } };
    const changed = run.steps.filter((s) => s.stepId in steps);
    for (const s of changed) {
      s.state = steps[s.stepId]!;
      s.revision += 1n;
      s.progressPercent = s.state === RUNNING ? 40 : undefined;
      s.error = s.state === FAILED_RETRYABLE ? create(ProvisioningErrorSchema, { code: ProvisioningErrorCode.UNAVAILABLE, message: 'Combine didn’t answer in time.' })
        : s.state === WAITING_FOR_USER ? create(ProvisioningErrorSchema, { code: ProvisioningErrorCode.CONFIRMATION_REQUIRED, message: 'More people joined the team.' }) : undefined;
      if (s.state === SUCCEEDED) {
        s.resources = create(ProjectProvisioningRunSchema, { steps: [{ resources: [{ service: s.service, kind: s.kind, id: RESOURCES[s.kind]?.id ?? s.stepId, name: s.title }] }] }).steps[0]!.resources;
      }
    }
    run.state = state;
    run.eventVersion += 1n;
    return toWireJson(ProjectProvisioningProgressEventSchema, create(ProjectProvisioningProgressEventSchema, {
      type: 'project_provisioning', runId: run.runId, eventVersion: run.eventVersion, state, changedSteps: changed, retained: run.retained, waitingReason: run.waitingReason,
    }));
  }
  finish(run: ProjectProvisioningRun): unknown {
    return this.set(run, Object.fromEntries(run.steps.map((s) => [s.stepId, SUCCEEDED])), ProvisioningRunState.SUCCEEDED);
  }
}
