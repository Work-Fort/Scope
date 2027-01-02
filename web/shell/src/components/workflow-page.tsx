// SPDX-License-Identifier: Apache-2.0
/**
 * A published workflow's page in the App Store, and the pages with its steps,
 * what it may do and what it tells agents. All of those come from the bundle
 * that the entry names, never from what its author says about it. It is added
 * with one click, which is bound to exactly what is shown here.
 */
import { For, Match, Show, Switch, createEffect, createSignal, untrack, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { CatalogSecurityScan, WorkflowBundle } from '@workfort/proto';
import { installsPaused } from '../lib/security-check';
import { voidOn } from '../lib/void-events';
import { BundleError, loadBundle } from '../lib/workflow-bundle';
import {
  abilitiesOf, abilitySummary, instructionCount, instructionsOf, isCareful, needsOf, readable, rulesOf, sentenceOf, stepsOf, type Effect,
} from '../lib/workflow-facts';
import { WorkflowImportError, addWorkflow, checkWorkflow, type AddState, type ImportProblem, type Listed } from '../lib/workflow-import';
import { rememberAdded } from '../lib/workflow-adds';
import { BackLink } from './app-detail-page';
import AppIcon from './app-icon';
import { SecurityFindings, SecurityResultLabel, SecurityWarning, checkedAt, findingsOf } from './security-check';
import WorkflowPreview from './workflow-preview';

export type WorkflowSubpage = 'steps' | 'permissions' | 'instructions';
export const isSubpage = (value: string): value is WorkflowSubpage => ['steps', 'permissions', 'instructions'].includes(value);

const PATHS = {
  steps: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  shield: 'M12 3 5 5.5V11c0 4.5 2.9 8 7 10 4.1-2 7-5.5 7-10V5.5L12 3Zm-3 9 2.2 2.2L15.3 10',
  agent: 'M12 4v4M7 8h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2ZM2.5 12v3M21.5 12v3M9.5 12.5v1M14.5 12.5v1',
  chat: 'M12 4a8 8 0 0 1 0 16 8.5 8.5 0 0 1-3.5-.7L4 20.5l1.3-4A8 8 0 0 1 12 4Z',
  work: 'M5 4h14v16H5zM9 9h6M9 13h6',
  code: 'm8 7-5 5 5 5M16 7l5 5-5 5',
  warning: 'M12 4 2.8 20h18.4L12 4Zm0 6v4.5M12 17.3h.01',
  next: 'm9 6 6 6-6 6',
} as const;
type SignName = keyof typeof PATHS;

const Sign: Component<{ name: SignName }> = (props) => (
  <svg class={['workflow-sign', { 'workflow-sign--careful': props.name === 'warning' }]} data-sign={props.name} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d={PATHS[props.name]} />
  </svg>
);

const SIGNS: Readonly<Record<string, SignName>> = {
  wake: 'agent', timed_wake: 'agent', restart_worker: 'agent', memory_review: 'agent',
  post_message: 'chat', gate_card: 'chat',
  create_item: 'work', transition: 'work', update_fields: 'work', link: 'work',
};
const signOf = (action: string): SignName => (isCareful(action) ? 'warning' : (SIGNS[action] ?? 'code'));

/** What happens by itself, with the author's text that goes out. */
const Effects: Component<{ effects: Effect[] }> = (props) => (
  <For each={props.effects}>
    {({ action, text }) => (
      <div class="workflow-list__part" data-effect={action}>
        <p class="workflow-list__muted">{sentenceOf(action)}</p>
        <Show when={text}>{(words) => <p class="workflow-list__quote">{readable(words())}</p>}</Show>
      </div>
    )}
  </For>
);

/** What only some people can read: the code is there, but one click away. */
const Condition: Component<{ guard: string; event?: string }> = (props) => (
  <>
    <Show when={props.guard}><p class="workflow-list__muted">Has a condition</p></Show>
    <Show when={props.guard || props.event}>
      <details class="workflow-list__details">
        <summary><span class="workflow-list__closed">Show details</span><span class="workflow-list__open">Hide details</span></summary>
        <Show when={props.event}><code>{props.event}</code></Show>
        <Show when={props.guard}><code>{props.guard}</code></Show>
      </details>
    </Show>
  </>
);

const Steps: Component<{ bundle: WorkflowBundle }> = (props) => (
  <>
    <ol class="workflow-list" data-workflow-steps>
      <For each={stepsOf(props.bundle)}>
        {({ name, approval, timed, moves }, i) => (
          <li data-step={name}>
            <span class="workflow-list__number" aria-hidden="true">{i() + 1}</span>
            <div>
              <strong>{name}</strong>
              <Show when={approval}>
                {(rule) => (
                  <>
                    <p>{rule().count === 1 ? '1 approval' : `${rule().count} approvals`}: {rule().who ?? 'Anybody'}</p>
                    <Show when={rule().rules.length > 0}><p class="workflow-list__muted">{rule().rules.join('. ')}.</p></Show>
                    <Show when={rule().rejected}><p class="workflow-list__muted">If declined: {rule().rejected}</p></Show>
                  </>
                )}
              </Show>
              <Show when={timed}><p>{sentenceOf('timed_wake')}</p></Show>
              <For each={moves}>
                {(move) => (
                  <div class="workflow-list__part">
                    <p>{move.name} <span class="workflow-list__muted">→ {move.to}</span>{move.who && move.who !== approval?.who ? `: ${move.who}` : ''}</p>
                    <Condition guard={move.guard} />
                    <Effects effects={move.effects} />
                  </div>
                )}
              </For>
            </div>
          </li>
        )}
      </For>
    </ol>
    <Show when={props.bundle.starterRules.length > 0}>
      <void-section data-workflow-rules>
        <void-section-head><h2>Suggested rules</h2></void-section-head>
        <ul class="workflow-list">
          <For each={rulesOf(props.bundle)}>
            {(rule) => (
              <li data-rule={rule.name}>
                <Sign name={rule.effects.some((e) => isCareful(e.action)) ? 'warning' : 'work'} />
                <div>
                  <strong>{rule.name}</strong>
                  <p>{rule.when}</p>
                  <Condition guard={rule.guard} event={rule.event} />
                  <Show when={rule.vars}><p class="workflow-list__quote">{rule.vars}</p></Show>
                  <Effects effects={rule.effects} />
                </div>
              </li>
            )}
          </For>
        </ul>
      </void-section>
    </Show>
  </>
);

const Permissions: Component<{ bundle: WorkflowBundle }> = (props) => (
  <ul class="workflow-list" data-workflow-permissions>
    <For each={abilitiesOf(props.bundle)}>
      {({ action, sentence, careful, where }) => (
        <li data-ability={action} data-careful={careful ? '' : undefined}>
          <Sign name={signOf(action)} />
          <div><strong>{sentence}</strong><p class="workflow-list__muted">{where}</p></div>
        </li>
      )}
    </For>
  </ul>
);

/** Every instruction in full. Only plain placeholders are shortened. */
const Instructions: Component<{ bundle: WorkflowBundle }> = (props) => (
  <ul class="workflow-list" data-workflow-instructions>
    <For each={instructionsOf(props.bundle)}>
      {({ from, text, vars }) => (
        <li data-instruction>
          <Sign name="agent" />
          <div>
            <strong>{from}</strong>
            <p class="workflow-list__quote">{readable(text)}</p>
            <Show when={vars}><p class="workflow-list__quote" data-instruction-vars>{vars}</p></Show>
          </div>
        </li>
      )}
    </For>
  </ul>
);

const TITLES: Readonly<Record<WorkflowSubpage, string>> = {
  steps: 'Steps', permissions: 'What it may do', instructions: 'What agents are told',
};

const CANNOT_SHOW = 'This workflow can’t be shown, so it can’t be added.';
const STORE_AWAY = 'The store can’t be reached. Try again.';

/** Problems in the alert above the button, and what helps. The others stand where the button would be. */
const ALERTS: Readonly<Partial<Record<ImportProblem, { text: string; action?: 'Reload' | 'Retry' }>>> = {
  changed: { text: 'This workflow has changed. Look at it again before you add it.', action: 'Reload' },
  gone: { text: 'This workflow is no longer in the store.' },
  broken: { text: CANNOT_SHOW },
  store: { text: STORE_AWAY, action: 'Retry' },
  flow: { text: 'Workflows is not responding', action: 'Retry' },
};

interface Props {
  fort: string;
  listed: Listed;
  tags: string[];
  /** The page to show instead of the workflow's own. */
  subpage?: WorkflowSubpage;
  /** The address of the workflow's page, or of one of its others. */
  path: (subpage?: WorkflowSubpage) => string;
  /** Where the list is. */
  listPath: string;
  /** Whether the fort has the Workflows app. */
  hasFlow: boolean;
  /** Opens the setup window of the Workflows app; missing when this person can't add it. */
  onAddFlow?: () => void;
  /** The Workflows app was just added from here, so the workflow follows by itself. */
  addNext: boolean;
  onAddNextDone: () => void;
  /** Reads the source again. */
  onReload: () => void;
  onNavigate: (path: string) => void;
}

const WorkflowPage: Component<Props> = (props) => {
  const workflow = () => props.listed.workflow;
  /** Exactly what is shown: answers about anything else are dropped. */
  const key = () => `${props.fort} ${props.listed.source.id} ${workflow().id} ${workflow().entry_digest}`;

  const [attempt, setAttempt] = createSignal(0);
  const [bundle, setBundle] = createSignal<WorkflowBundle | null>(null);
  const [bundleError, setBundleError] = createSignal<BundleError | null>(null);
  const [state, setState] = createSignal<AddState | null>(null);
  const [problem, setProblem] = createSignal<ImportProblem | null>(null);
  const [adding, setAdding] = createSignal(false);
  /** The result of a check that came after the catalog was read. */
  const [newerScan, setNewerScan] = createSignal<CatalogSecurityScan | undefined>(undefined);
  const scan = () => newerScan() ?? workflow().security_scan;
  const paused = () => installsPaused(scan());

  createEffect(
    () => [key(), attempt()] as const,
    ([shown, tries], before) => {
      const same = before?.[0] === shown;
      if (!same) setNewerScan(undefined);
      // Only a bundle that couldn't be loaded is asked for again.
      if (same && tries > 0 && untrack(bundle)) return;
      setBundle(null);
      setBundleError(null);
      const { workflow: entry, source } = untrack(() => props.listed);
      const loading = new AbortController();
      loadBundle(entry, source.url, loading.signal).then(
        (loaded) => { if (!loading.signal.aborted) setBundle(loaded); },
        (e: unknown) => { if (!loading.signal.aborted) setBundleError(e instanceof BundleError ? e : new BundleError('not read')); },
      );
      return () => loading.abort();
    },
  );

  const fail = (e: unknown) => {
    if (e instanceof WorkflowImportError) {
      if (e.scan) setNewerScan(e.scan);
      setProblem(e.problem);
    } else {
      console.error(e);
      setProblem('flow');
    }
  };
  const arrived = (next: AddState) => {
    setState(next);
    if (next.kind === 'added') untrack(() => rememberAdded(props.fort, props.listed, next.templateId));
  };

  /** `now` is the state that was just set: a signal has its new value only later. */
  async function add(now = untrack(state)) {
    if (now?.kind !== 'ready' || untrack(adding) || untrack(paused)) return;
    const { fort, listed } = untrack(() => ({ fort: props.fort, listed: props.listed }));
    const shown = untrack(key);
    setAdding(true);
    setProblem(null);
    try {
      const next = await addWorkflow(fort, listed, now.key);
      if (shown === untrack(key)) arrived(next);
      else if (next.kind === 'added') rememberAdded(fort, listed, next.templateId);
    } catch (e) {
      if (shown === untrack(key)) fail(e);
    } finally {
      setAdding(false);
    }
  }

  // What can't be shown can't be added: nothing is asked before the bundle was read.
  createEffect(
    () => (props.hasFlow && bundle() ? `${key()} ${attempt()}` : ''),
    (ask) => {
      setState(null);
      setProblem(null);
      if (!ask) return;
      let current = true;
      const { fort, listed } = untrack(() => ({ fort: props.fort, listed: props.listed }));
      checkWorkflow(fort, listed).then(
        (next) => {
          if (!current) return;
          arrived(next);
          if (!untrack(() => props.addNext)) return;
          props.onAddNextDone();
          void add(next);
        },
        (e: unknown) => { if (current) fail(e); },
      );
      return () => { current = false; };
    },
  );

  const alert = () => {
    const failed = bundleError();
    if (failed) return failed.broken ? { text: CANNOT_SHOW } : { text: STORE_AWAY, action: 'Retry' as const };
    const why = problem();
    return why ? ALERTS[why] : undefined;
  };
  const added = () => { const s = state(); return s?.kind === 'added' ? s : undefined; };
  const ready = () => { const s = state(); return s?.kind === 'ready' ? s : undefined; };
  const boards = () => `/forts/${props.fort}/flow/boards`;

  const Action: Component<{ name: string; outline?: boolean; small?: boolean; disabled?: boolean; onPress: () => void; children: JSX.Element }> = (p) => (
    <void-button size={p.small ? 'sm' : undefined} variant={p.outline ? 'outline' : 'filled'} prop:disabled={p.disabled ?? false} ref={voidOn('void-button', 'void-click', () => { if (!p.disabled) p.onPress(); })} data-action={p.name}>
      {p.children}
    </void-button>
  );
  const Note: Component<{ children: JSX.Element }> = (p) => <p class="workflow-page__note" data-workflow-note>{p.children}</p>;

  const Actions: Component = () => (
    <div class="app-page__actions">
      <Switch>
        <Match when={bundleError()}>{null}</Match>
        <Match when={!props.hasFlow}>
          <Show when={props.onAddFlow} fallback={<Note>This Fort doesn’t have the Workflows app. Ask a Fort admin to add it.</Note>}>
            {(addFlow) => <Action name="add-with-flow" disabled={paused() || !bundle()} onPress={() => addFlow()()}>Add Workflows too</Action>}
          </Show>
        </Match>
        <Match when={problem() === 'forbidden'}><Note>Ask a Fort admin to add this workflow.</Note></Match>
        <Match when={problem() === 'outdated'}><Note>Update Workflows to add this.</Note></Match>
        <Match when={added()}>
          {(now) => (
            <>
              <void-state color="success" data-workflow-added>Added</void-state>
              <Show when={now().setUp} fallback={<Action name="set-up" onPress={() => props.onNavigate(`${boards()}?setup=${encodeURIComponent(now().templateId)}`)}>Set up</Action>}>
                <Action name="open-workflows" outline onPress={() => props.onNavigate(boards())}>Open in Workflows</Action>
              </Show>
            </>
          )}
        </Match>
        <Match when={true}>
          <Action name="add-workflow" disabled={!ready() || adding() || paused() || !!problem() && problem() !== 'store' && problem() !== 'flow'} onPress={() => void add()}>
            {ready()?.key ? 'Try on a new board' : 'Add to your Fort'}
          </Action>
        </Match>
      </Switch>
    </div>
  );

  const Fact: Component<{ name: string; label: string; children: JSX.Element }> = (p) => (
    <void-row data-info={p.name}><void-row-text><span class="app-page__label">{p.label}</span></void-row-text>{p.children}</void-row>
  );
  const More: Component<{ page: WorkflowSubpage; sign: SignName; text: string }> = (p) => (
    <Show when={p.text}>
      <li>
        <a link href={props.path(p.page)} data-workflow-more={p.page}>
          <Sign name={p.sign} />
          <span><strong>{TITLES[p.page]}</strong><span class="workflow-list__muted">{p.text}</span></span>
          <Sign name="next" />
        </a>
      </li>
    </Show>
  );

  return (
    <Show
      when={props.subpage}
      fallback={
        <>
          <BackLink href={props.listPath} action="all-workflows">All workflows</BackLink>
          <Show when={alert()}>
            {(now) => (
              <void-alert color={now().action === 'Reload' ? 'info' : 'error'} data-workflow-problem>
                <void-alert-description>
                  <div class="workflow-page__notice">
                    <span>{now().text}</span>
                    <Show when={now().action}>
                      {(action) => (
                        <Action name={action().toLowerCase()} outline small onPress={() => (action() === 'Reload' ? props.onReload() : setAttempt((n) => n + 1))}>{action()}</Action>
                      )}
                    </Show>
                  </div>
                </void-alert-description>
              </void-alert>
            )}
          </Show>
          <header class="app-page__head">
            <span class="app-page__icon"><AppIcon name={workflow().name} label={workflow().label} src={workflow().icon_url} size={72} /></span>
            <div class="app-page__title">
              <h1 data-void-type="title">{workflow().label}</h1>
              <p>{workflow().tagline}</p>
            </div>
            <Actions />
          </header>
          <SecurityWarning scan={scan()} installed={!!added()} />

          <void-split ratio="2:1">
            <void-stack gap="group">
              <Show when={!bundle() && !bundleError()}>
                <div class="app-store__loading"><void-spinner label="Loading the workflow" /></div>
              </Show>
              <Show when={bundle()} keyed>
                {(read) => (
                  <>
                    <WorkflowPreview bundle={read} />
                    <ul class="workflow-more">
                      <More page="steps" sign="steps" text={read.steps.map((s) => s.name).join(', ')} />
                      <More page="permissions" sign="shield" text={abilitySummary(abilitiesOf(read))} />
                      <More page="instructions" sign="agent" text={instructionsOf(read).length ? instructionCount(instructionsOf(read).length) : ''} />
                    </ul>
                  </>
                )}
              </Show>
              <SecurityFindings items={findingsOf(scan())} remedies={!!added()} />
            </void-stack>

            <void-card variant="bordered" class="app-page__info" data-workflow-info>
              <void-card-body>
                <void-rows>
                  <Fact name="security" label="Security check"><SecurityResultLabel scan={scan()} /></Fact>
                  <Show when={checkedAt(scan())}>{(time) => <Fact name="checked" label="Checked"><span>{time()}</span></Fact>}</Show>
                  <Fact name="source" label="Source"><span>{props.listed.source.name}</span></Fact>
                  <Fact name="version" label="Version"><span>{workflow().version.replace(/^v/, '')}</span></Fact>
                  <Fact name="author" label="Made by">
                    <span>
                      <Show when={workflow().author.url} fallback={workflow().author.name}>
                        <a href={workflow().author.url} target="_blank" rel="noopener noreferrer">{workflow().author.name}</a>
                      </Show>
                    </span>
                  </Fact>
                  <Fact name="license" label="License"><span>{workflow().license}</span></Fact>
                  <Show when={bundle() && needsOf(bundle()!).join(', ')}>{(needs) => <Fact name="needs" label="Needs"><span>{needs()}</span></Fact>}</Show>
                  <Show when={props.tags.length > 0}>
                    <Fact name="tags" label="Tags">
                      <span class="app-page__values app-page__values--tags">
                        <For each={props.tags}>{(tag) => <void-badge variant="outline">{tag}</void-badge>}</For>
                      </span>
                    </Fact>
                  </Show>
                </void-rows>
              </void-card-body>
            </void-card>
          </void-split>
        </>
      }
    >
      {(subpage) => (
        <>
          <BackLink href={props.path()} action="workflow">{workflow().label}</BackLink>
          <div class="app-page__title" data-workflow-subpage={subpage()}>
            <h1 data-void-type="title">{TITLES[subpage()]}</h1>
            <p>Nothing starts until you set it up.</p>
          </div>
          <Show
            when={bundle()}
            keyed
            fallback={
              <Show when={bundleError()} fallback={<div class="app-store__loading"><void-spinner label="Loading the workflow" /></div>}>
                <void-alert color="error" data-workflow-problem><void-alert-description>{alert()?.text}</void-alert-description></void-alert>
              </Show>
            }
          >
            {(read) => (
              <Switch>
                <Match when={subpage() === 'steps'}><Steps bundle={read} /></Match>
                <Match when={subpage() === 'permissions'}><Permissions bundle={read} /></Match>
                <Match when={subpage() === 'instructions'}><Instructions bundle={read} /></Match>
              </Switch>
            )}
          </Show>
        </>
      )}
    </Show>
  );
};

export default WorkflowPage;
