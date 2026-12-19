import { For, Show, onSettled, type Component } from 'solid-js';
import type { LocalStackComponent } from '../lib/mobile';
import {
  UPDATE_STEPS,
  applyUpdates,
  cancelConfirm,
  localStack,
  pendingComponents,
  reasonText,
  refresh,
  versionText,
} from '../stores/local-stack';
import { formatCheckedAt } from './app-update-settings';
import { voidOn } from '../lib/void-events';

const KIND_CAPTION: Record<LocalStackComponent['kind'], string> = {
  service: 'Service container',
  worker_runtime: 'Agent worker image',
  tools: 'Agent tools volume',
};

/** The muted line next to the buttons. */
export function statusText(): string {
  const s = localStack();
  if (s.applying) return 'Updating containers…';
  if (s.checking) return 'Checking…';
  if (s.error) return `Could not update: ${s.error}`;
  const u = s.updates;
  if (!u) return 'Not checked yet';
  const checked = u.checked_at ? ` · checked ${formatCheckedAt(Date.parse(u.checked_at))}` : '';
  const n = pendingComponents(u).length;
  if (n === 0) return `Everything is up to date${checked}`;
  return `${n === 1 ? '1 update' : `${n} updates`} ready${checked}`;
}

function stepIcon(status: string | undefined) {
  switch (status) {
    case 'running':
      return <void-spinner size="sm" label="Running" />;
    case 'done':
      return (
        <void-badge size="sm" color="success" variant="outline">
          Done
        </void-badge>
      );
    case 'error':
      return (
        <void-badge size="sm" color="error" variant="outline">
          Failed
        </void-badge>
      );
    case 'waiting':
      return (
        <void-badge size="sm" color="warning" variant="outline">
          Waiting
        </void-badge>
      );
    default:
      return (
        <span data-void-type="caption" class="local-stack__not-started">
          Not started
        </span>
      );
  }
}

/**
 * Settings > Local WorkFort (desktop, once set up): the stack's service
 * containers, agent worker images and agent tools with current vs target
 * versions, and the 1-click "Update containers" run with per-step progress
 * and the running-agent-workers question.
 */
const LocalStackSettings: Component = () => {
  onSettled(() => {
    if (!localStack().applying) void refresh();
  });

  const showSteps = () => {
    const s = localStack();
    return s.applying || s.finished || Boolean(s.error) || Object.keys(s.steps).length > 0;
  };

  return (
    <div class="local-stack" data-local-stack>
      <div class="about-settings__actions">
        <void-button
          size="sm"
          data-local-stack="apply"
          prop:disabled={localStack().applying || !localStack().updates?.pending}
          ref={voidOn('void-button', 'void-click', () => void applyUpdates())}
        >
          Update containers
        </void-button>
        <void-button
          size="sm"
          variant="outline"
          data-local-stack="check"
          prop:disabled={localStack().applying || localStack().checking}
          ref={voidOn('void-button', 'void-click', () => void refresh())}
        >
          Check again
        </void-button>
        <span role="status" class="about-settings__feedback" data-local-stack="status">
          {statusText()}
        </span>
      </div>
      <Show when={localStack().confirm}>
        {(workers) => (
          <void-alert color="warning" data-local-stack-confirm>
            <void-alert-title>
              {workers().length === 1 ? 'An agent is working' : `${workers().length} agents are working`}
            </void-alert-title>
            <void-alert-description>
              Updating restarts Flow and the agent runtime, which interrupts{' '}
              {workers()
                .map((w) => w.work_item ?? w.name)
                .join(', ')}
              . Wait until they finish, or update now.
            </void-alert-description>
            <void-alert-actions>
              <void-button
                size="sm"
                variant="outline"
                data-local-stack="wait"
                ref={voidOn('void-button', 'void-click', () => cancelConfirm())}
              >
                Wait
              </void-button>
              <void-button
                size="sm"
                color="warning"
                data-local-stack="confirm"
                ref={voidOn('void-button', 'void-click', () => void applyUpdates(true))}
              >
                Update anyway
              </void-button>
            </void-alert-actions>
          </void-alert>
        )}
      </Show>

      <Show when={showSteps()}>
        <section class="about-settings__group" aria-labelledby="local-stack-progress" data-local-stack-progress>
          <h3 class="about-settings__heading" id="local-stack-progress">Progress</h3>
          <void-rows>
            <For each={UPDATE_STEPS}>
              {(s) => {
                const state = () => localStack().steps[s.step];
                return (
                  <void-row data-local-stack-step={s.step} data-status={state()?.status ?? 'pending'}>
                    <void-row-text>
                      <span>{s.label}</span>
                      <Show when={state()?.message}>
                        <span data-void-type="caption" class="about-settings__caption">
                          {state()?.message}
                        </span>
                      </Show>
                    </void-row-text>
                    {stepIcon(state()?.status)}
                  </void-row>
                );
              }}
            </For>
          </void-rows>
          <For each={localStack().warnings}>
            {(w) => (
              <void-alert color="caution" data-local-stack-warning>
                <void-alert-description>{w}</void-alert-description>
              </void-alert>
            )}
          </For>
        </section>
      </Show>

      <section class="about-settings__group" aria-labelledby="local-stack-containers">
        <h3 class="about-settings__heading" id="local-stack-containers">Containers</h3>
        <Show
          when={localStack().updates?.components.length}
          fallback={<p class="about-settings__empty">{statusText()}</p>}
        >
          <void-rows>
            <For each={localStack().updates?.components ?? []} keyed={(c: LocalStackComponent) => c.id}>
              {(c) => (
                <void-row data-local-stack-component={c().id}>
                  <void-row-text>
                    <span>{c().label}</span>
                    <span data-void-type="caption" class="about-settings__caption">
                      {KIND_CAPTION[c().kind]}
                      <Show when={c().pending}> · {reasonText(c())}</Show>
                    </span>
                  </void-row-text>
                  <span class="local-stack__versions">
                    <Show
                      when={c().pending && versionText(c().current) !== versionText(c().target)}
                      fallback={
                        <span data-void-type="code" data-local-stack-version="current">
                          {versionText(c().current ?? c().target)}
                        </span>
                      }
                    >
                      <span data-void-type="code" data-local-stack-version="current">
                        {versionText(c().current)}
                      </span>
                      <span aria-label="to" class="local-stack__arrow">→</span>
                      <span data-void-type="code" data-local-stack-version="target">
                        {versionText(c().target)}
                      </span>
                    </Show>
                    <void-badge
                      size="sm"
                      variant="filled"
                      color={c().pending ? 'warning' : 'success'}
                      data-local-stack-badge={c().pending ? 'pending' : 'current'}
                    >
                      {c().pending ? 'Update' : 'Up to date'}
                    </void-badge>
                  </span>
                </void-row>
              )}
            </For>
          </void-rows>
        </Show>
      </section>

    </div>
  );
};

export default LocalStackSettings;
