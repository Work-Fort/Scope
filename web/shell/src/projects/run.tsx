// SPDX-License-Identifier: Apache-2.0
/** A setup that runs in Flow: its steps, what the person has to do, and where to go when it is done. */
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Component } from 'solid-js';
import { useLocation, useNavigate } from '@solidjs/router';
import {
  AudienceScope, MergePolicy, ProvisioningErrorCode, ProvisioningRunState, ProvisioningStepState, PublicationApprovalMode,
  type InstanceMergePolicy, type ProjectProvisioningRun, type ProjectProvisioningStep, type ProjectStepConfirmation, type PublicationPolicy,
} from '@workfort/proto';
import { navigateDeepLink } from '../lib/deep-link';
import {
  askConfirmation, cancelRun, confirmStep, createImportSource, getMergePolicy, getPublicationPolicy, newKey, retryStep, revokePublication,
} from './api';
import { followRun, type Following } from './follow';
import {
  audienceText, isFinal, keptText, kindName, MERGE_TEXT, resourceOf, resourceRoute, runState, stepState, urlProblem,
} from './model';
import { Button, errorText, Facts, failureText, Notice, Text } from './parts';
import { StepProgress, type ProgressStep } from './step-progress';

/** One key for each thing the person does, so that a click after a lost answer repeats it and doesn't do it twice. */
const keys = () => {
  const made = new Map<string, string>();
  return (what: string) => {
    const key = made.get(what) ?? newKey();
    made.set(what, key);
    return key;
  };
};

export const RunView: Component<{ fort: string; runId: string; onNew: () => void }> = (props) => {
  const { fort, runId } = props;
  const navigate = useNavigate();
  const location = useLocation();
  const [run, setRun] = createSignal<ProjectProvisioningRun | undefined>();
  const [failure, setFailure] = createSignal('');
  const [busy, setBusy] = createSignal('');
  const [cancelling, setCancelling] = createSignal(false);
  const keyOf = keys();
  const following: Following = followRun(fort, runId, {
    run: (next) => { setRun(next); setFailure(''); },
    failed: (e) => setFailure(errorText(e)),
  });
  onCleanup(following.stop);

  const act = async (what: string, call: () => Promise<ProjectProvisioningRun>) => {
    if (busy()) return;
    setBusy(what);
    setFailure('');
    try {
      following.put(await call());
    } catch (e) {
      setFailure(errorText(e));
      // It may have changed meanwhile, for example on another device.
      if (e instanceof Error) await following.refresh().then(() => setFailure(errorText(e)));
    } finally {
      setBusy('');
    }
  };
  const retry = (s: ProjectProvisioningStep) =>
    act(`retry:${s.stepId}`, () => retryStep(fort, runId, s.stepId, keyOf(`retry:${s.stepId}:${s.revision}`)));
  const cancel = () => {
    setCancelling(false);
    void act('cancel', () => cancelRun(fort, runId, keyOf('cancel')));
  };

  const stepOf = (id: string) => run()?.steps.find((s) => s.stepId === id);
  const steps = createMemo((): ProgressStep[] => (run()?.steps ?? []).map((s) => ({
    id: s.stepId,
    title: s.title || kindName(s.service, s.kind),
    caption: kindName(s.service, s.kind),
    state: stepState(s.state),
    percent: s.state === ProvisioningStepState.RUNNING ? s.progressPercent : undefined,
    problem: s.state === ProvisioningStepState.SUCCEEDED ? undefined : s.error?.message || undefined,
  })));
  const done = () => run()?.steps.filter((s) => s.state === ProvisioningStepState.SUCCEEDED).length ?? 0;
  const links = createMemo(() => {
    const r = run();
    if (!r) return [];
    return ([['sharkfin', 'channel', 'Open the channel'], ['combine', 'repository', 'Open the repository'], ['flow', 'board', 'Open the board']] as const)
      .flatMap(([service, kind, label]) => {
        const found = resourceOf(r, service, kind);
        // A cancelled setup may have removed it again.
        const route = found && r.state !== ProvisioningRunState.CANCELLED && resourceRoute(found);
        return route ? [{ label, route, kind }] : [];
      });
  });
  const boardId = createMemo(() => {
    const r = run();
    return r?.state === ProvisioningRunState.SUCCEEDED ? resourceOf(r, 'flow', 'board')?.id : undefined;
  });
  const go = (route: string) => navigateDeepLink(route, fort, location.pathname, navigate, location.search);

  return (
    <div class="project-stack" data-run={runId}>
      <Show when={failure()}><Notice color="error" name="run-error">{failure()}</Notice></Show>
      <Show when={run()} fallback={<Show when={!failure()}><p class="project-quiet">Loading…</p></Show>}>
        {(r) => (
          <>
            <div class="project-run__head">
              <div>
                <h2 tabindex="-1">{r().displayName || 'Project'}</h2>
                <p class="project-quiet" aria-live="polite">{done()} of {r().steps.length} steps done</p>
              </div>
              <void-state data-run-state color={runState(r().state).color} prop:pulse={runState(r().state).pulse ?? false}>
                {runState(r().state).text}
              </void-state>
            </div>
            <void-progress aria-label="Progress of the setup" prop:value={r().steps.length ? (100 * done()) / r().steps.length : 0} />
            <Show when={r().waitingReason}><Notice color="warning" name="waiting">{r().waitingReason}</Notice></Show>
            <Show when={!isFinal(r())}>
              <p class="project-quiet">You can close WorkFort. The setup goes on, and you can come back to it on any device.</p>
            </Show>
            <Show when={links().length}>
              <div class="project-actions" data-run-links>
                <For each={links()} keyed={(l) => l.kind}>
                  {(l) => <Button variant={r().state === ProvisioningRunState.SUCCEEDED ? 'filled' : 'outline'} onPress={() => go(l().route)}>{l().label}</Button>}
                </For>
              </div>
            </Show>

            <StepProgress
              label="Steps of the setup" steps={steps()}
              actions={(id) => (
                <Show when={stepOf(id)?.state === ProvisioningStepState.FAILED_RETRYABLE && !isFinal(r()) && r().state !== ProvisioningRunState.CANCEL_REQUESTED}>
                  <Button size="sm" label={`Try again: ${stepOf(id)!.title}`} disabled={!!busy()} onPress={() => void retry(stepOf(id)!)}>Try again</Button>
                </Show>
              )}
              detail={(id) => (
                <Show when={stepOf(id)?.state === ProvisioningStepState.WAITING_FOR_USER && r().state !== ProvisioningRunState.CANCEL_REQUESTED}>
                  <Confirmation fort={fort} run={r()} step={stepOf(id)!} busy={!!busy()} onConfirm={(c) =>
                    act(`confirm:${id}`, () => confirmStep(fort, runId, id, { confirmationId: c.confirmationId, idempotencyKey: keyOf(`confirm:${c.confirmationId}`) }))} />
                </Show>
              )}
            />

            <Show when={r().retained.length}>
              <section class="project-stack" data-retained>
                <h3>Left in place</h3>
                <void-rows>
                  <For each={r().retained} keyed={(k) => `${k.service}/${k.kind}/${k.id}`}>
                    {(k) => (
                      <void-row>
                        <void-row-text>
                          <span>{k().name || kindName(k().service, k().kind)}</span>
                          <span data-void-type="caption">{kindName(k().service, k().kind)} in {k().service}. {k().detail || keptText(k().reason)}</span>
                        </void-row-text>
                      </void-row>
                    )}
                  </For>
                </void-rows>
              </section>
            </Show>

            <Show when={boardId()} keyed>{(id) => <Policies fort={fort} instanceId={id} />}</Show>

            <div class="project-actions">
              <Show when={!isFinal(r()) && r().state !== ProvisioningRunState.CANCEL_REQUESTED && !cancelling()}>
                <Button variant="ghost" disabled={!!busy()} onPress={() => setCancelling(true)}>Cancel the setup</Button>
              </Show>
              <Button variant="ghost" onPress={props.onNew}>Set up another project</Button>
            </div>
            <Show when={cancelling() && !isFinal(r())}>
              <section class="project-ask" data-cancel>
                <p>Cancel this setup? What it made and nobody used is removed. Imported content, your changes, teams and new GitHub repositories stay.</p>
                <div class="project-actions">
                  <Button variant="filled" disabled={!!busy()} onPress={cancel}>Cancel the setup</Button>
                  <Button onPress={() => setCancelling(false)}>Keep going</Button>
                </div>
              </section>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
};

/** A step that waits: show what it would do now, then let the person accept exactly that. */
const Confirmation: Component<{
  fort: string; run: ProjectProvisioningRun; step: ProjectProvisioningStep; busy: boolean; onConfirm: (c: ProjectStepConfirmation) => Promise<void>;
}> = (props) => {
  const [found, setFound] = createSignal<ProjectStepConfirmation | undefined>();
  const [problem, setProblem] = createSignal('');
  const [asking, setAsking] = createSignal(false);
  const [url, setUrl] = createSignal('');
  const [token, setToken] = createSignal('');
  const [renewing, setRenewing] = createSignal(false);
  const imports = () => props.step.kind === 'repository' && props.step.error?.code === ProvisioningErrorCode.IMPORT_REF_INVALID;

  // Something changed since: what was shown is no longer what would be accepted.
  createEffect(() => props.step.revision, () => { setFound(undefined); });

  const inspect = async (replacementImportRef: string) => {
    const { runId } = props.run;
    const { stepId } = props.step;
    let answer = await askConfirmation(props.fort, runId, stepId, { idempotencyKey: newKey() });
    if (replacementImportRef) {
      const kept = answer.proposedInputs;
      answer = await askConfirmation(props.fort, runId, stepId, {
        idempotencyKey: newKey(),
        proposedInputs: { audience: kept?.audience ?? AudienceScope.TEAM, members: kept?.members ?? [], replacementImportRef },
      });
    }
    setFound(answer);
  };
  const guarded = async (what: () => Promise<void>, missing = '') => {
    if (asking()) return;
    setAsking(true);
    setProblem('');
    try {
      await what();
    } catch (e) {
      setProblem(missing ? failureText(e, missing) : errorText(e));
    } finally {
      setAsking(false);
    }
  };
  const ask = () => guarded(() => inspect(''));
  const renew = () => {
    const bad = urlProblem(url()) || (token().trim() ? '' : 'Enter a token.');
    if (bad) {
      setProblem(bad);
      return;
    }
    void guarded(async () => {
      const made = await createImportSource(props.fort, { sourceUrl: url().trim(), token: token().trim(), teamId: props.run.teamId });
      setToken('');
      await inspect(made.importRef);
      setRenewing(false);
    }, 'Combine in this fort can’t import private repositories');
  };

  return (
    <section class="project-ask" data-confirmation={props.step.stepId}>
      <Show when={problem()}><Notice color="error">{problem()}</Notice></Show>
      <Show when={found()} fallback={
        <div class="project-actions">
          <Button size="sm" variant="filled" disabled={asking() || props.busy} onPress={() => void ask()}>{asking() ? 'Checking…' : 'Review and confirm'}</Button>
          <Show when={imports()}><Button size="sm" onPress={() => setRenewing(true)}>Give access again</Button></Show>
        </div>
      }>
        {(c) => (
          <>
            <Facts name="confirmation" rows={[['Who can see it now', audienceText(c().audience)], ...(c().audience?.summary ? [['Details', c().audience!.summary] as [string, string]] : [])]} />
            <For each={c().blockedReasons} keyed={(b) => `${b.code}/${b.field}`}>{(b) => <Notice color="error">{b().message}</Notice>}</For>
            <div class="project-actions">
              <Button size="sm" variant="filled" disabled={props.busy || c().blockedReasons.length > 0} onPress={() => void props.onConfirm(c()).then(() => setFound(undefined))}>Confirm and go on</Button>
              <Button size="sm" disabled={asking()} onPress={() => void ask()}>Check again</Button>
            </div>
          </>
        )}
      </Show>
      <Show when={renewing()}>
        <Text label="Repository address" name="renewUrl" type="url" value={url()} onInput={setUrl} placeholder="https://github.com/owner/repo" helper="The repository that is imported. When you contribute through a fork, that is the original." />
        <Text label="GitHub token" name="renewToken" type="password" value={token()} onInput={setToken} helper="Goes to Combine only, and is deleted after the import." />
        <div class="project-actions"><Button size="sm" variant="filled" disabled={asking()} onPress={renew}>Use this access</Button></div>
      </Show>
    </section>
  );
};

/** What may leave the fort now, and the way to take that back. */
const Policies: Component<{ fort: string; instanceId: string }> = (props) => {
  const { fort, instanceId } = props;
  const [policy, setPolicy] = createSignal<PublicationPolicy | undefined>();
  const [merge, setMerge] = createSignal<InstanceMergePolicy | undefined>();
  const [problem, setProblem] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const key = newKey();
  const aborter = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { aborter.abort(); clearTimeout(timer); });

  const take = (p: PublicationPolicy) => {
    if (aborter.signal.aborted) return;
    setPolicy(p);
    setProblem('');
    clearTimeout(timer);
    // Flow stopped already. This waits until Combine confirmed it.
    if (p.consentRevokedAt && !p.revocationConfirmedAt) timer = setTimeout(load, 5000);
  };
  const load = () => {
    getPublicationPolicy(fort, instanceId, aborter.signal).then(take, (e) => {
      if (!aborter.signal.aborted) setProblem(errorText(e));
    });
  };
  load();
  getMergePolicy(fort, instanceId, aborter.signal).then((m) => { if (!aborter.signal.aborted) setMerge(m); }, () => {});

  const revoke = async () => {
    if (busy()) return;
    setBusy(true);
    try {
      take(await revokePublication(fort, instanceId, key));
    } catch (e) {
      setProblem(`${errorText(e)} Publishing may still be allowed.`);
    } finally {
      setBusy(false);
    }
  };
  const standing = () => policy()?.approvalMode === PublicationApprovalMode.LEAD_REVIEWED;
  const text = () => {
    const p = policy();
    if (!p) return problem() ? 'Not known' : 'Loading…';
    if (p.consentRevokedAt && !p.revocationConfirmedAt) return 'Stopped. Combine hasn’t confirmed it yet.';
    if (p.consentRevokedAt) return 'Stopped. Combine confirmed that nothing more can be published.';
    if (!p.target) return 'Nothing leaves this fort.';
    const to = p.target.forkName ? `${p.target.forkName}, for ${p.target.upstreamName}` : p.target.upstreamName;
    return standing() ? `A Lead may publish reviewed changes to ${to}.` : `A person approves each change before it goes to ${to}.`;
  };
  return (
    <section class="project-stack" data-policies>
      <h3>What may leave the fort</h3>
      <Show when={problem()}><Notice color="error">{problem()}</Notice></Show>
      <Facts name="policies" rows={[
        ['Publishing', text()],
        ['Merging', merge() ? MERGE_TEXT[merge()!.mergePolicy ?? MergePolicy.UNSPECIFIED]?.title ?? 'Not set' : 'Not known'],
      ]} />
      <Show when={standing()}>
        <div class="project-actions"><Button disabled={busy()} onPress={() => void revoke()}>Stop publishing</Button></div>
      </Show>
    </section>
  );
};
