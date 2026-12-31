// SPDX-License-Identifier: Apache-2.0
import { For, Show, createEffect, createMemo, createSignal, onSettled, type Component } from 'solid-js';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import { loadSudoJobs, showSudoRequest, switchSudoJobOff, type SudoJobs } from './api';
import { findJobs, readJobs, type Job, type JobRun } from './jobs';
import { Plain } from './plain';
import { age } from './reveal';

/** Between two looks at Flow while the jobs are shown; the second while a machine has yet to answer. */
export const REFRESH_MS = 15_000;
export const WAITING_REFRESH_MS = 3_000;
/** Runs shown before "Show All". */
const FEW_RUNS = 3;
/** With more jobs than this there is a search field. */
const FEW_JOBS = 6;

const STATES = {
  on: { label: 'On', color: 'success' },
  off: { label: 'Off', color: 'error' },
  unknown: { label: 'Unknown', color: 'warning' },
} as const;

const Run: Component<{ run: JobRun; now: number }> = (props) => (
  <li data-run={props.run.id}>
    <span class="sudo-run-head">
      <void-badge size="sm" color={props.run.tone}>{props.run.outcome}</void-badge>
      <Show when={props.run.startedAt !== null}>
        <span title={formatHostDate(new Date(props.run.startedAt!))}>Started {age(props.now - props.run.startedAt!)}</span>
      </Show>
      <span>by <Plain text={props.run.requester} /></span>
    </span>
    <Show when={props.run.inputs.length > 0}>
      <dl class="sudo-inputs">
        <For each={props.run.inputs}>
          {(i) => (
            <div>
              <dt><Plain text={i.name} /></dt>
              <dd><Plain text={i.value} /></dd>
            </div>
          )}
        </For>
      </dl>
    </Show>
  </li>
);

const JobCard: Component<{
  job: Job;
  now: number;
  sending: boolean;
  notSent: string | undefined;
  all: boolean;
  onAll: () => void;
}> = (props) => {
  const busy = () => props.sending || props.job.waiting;
  const off = () => {
    if (busy() || props.job.state !== 'on') return;
    const { item, machine, name, nonce } = props.job;
    void switchSudoJobOff({ item, machine_id: machine, job_name: name, nonce }).catch((e: unknown) =>
      console.error('fixed job:', e),
    );
  };
  return (
    <section class="sudo-job" data-job={props.job.item} aria-label={props.job.name}>
      <header>
        <div class="sudo-job-title">
          <h3><Plain text={props.job.name} /></h3>
          <void-badge data-state={props.job.state} color={STATES[props.job.state].color}>
            {STATES[props.job.state].label}
          </void-badge>
        </div>
        <Show when={props.job.state === 'on'}>
          <void-button size="sm" variant="outline" data-off prop:disabled={busy()} ref={voidOn('void-button', 'void-click', off)}>
            Switch Off
          </void-button>
        </Show>
      </header>
      <Show when={props.job.description}>
        <p><Plain text={props.job.description} /></p>
      </Show>
      <Show when={props.job.state === 'on' && busy()}>
        <p class="sudo-muted" role="status" data-waiting>
          {props.sending ? 'Signing and sending…' : 'Sent. The job stays on until the machine confirms that it is off.'}
        </p>
      </Show>
      <Show when={!busy() && props.notSent}>
        <p class="sudo-error" role="alert">Not switched off. {props.notSent}</p>
      </Show>
      <Show when={!busy() && !props.notSent && props.job.refused}>
        <p class="sudo-error" role="alert" data-refused>
          The machine didn’t switch it off: <Plain text={props.job.refused} />.
        </p>
      </Show>
      <Show when={props.job.state === 'off'}>
        <p class="sudo-muted" data-on-help>
          It starts no new runs. Switching it on takes an admin on the machine, or a sudo request that you review:
          <code>workfort-sudo-approver job-on <Plain text={props.job.name} /></code>
        </p>
      </Show>
      <Show when={props.job.state === 'unknown'}>
        <p class="sudo-muted">The machine’s report can’t be read.</p>
      </Show>
      <Show when={props.job.runs.length > 0} fallback={<p class="sudo-muted">No runs yet.</p>}>
        <h4>Recent runs</h4>
        <ul class="sudo-runs">
          <For each={props.all ? props.job.runs : props.job.runs.slice(0, FEW_RUNS)} keyed={(r) => r.id}>
            {(run) => <Run run={run()} now={props.now} />}
          </For>
        </ul>
        <Show when={props.job.runs.length > FEW_RUNS}>
          <void-button size="sm" variant="ghost" data-all-runs ref={voidOn('void-button', 'void-click', () => props.onAll())}>
            {props.all ? 'Show Fewer' : `Show All ${props.job.runs.length}`}
          </void-button>
        </Show>
      </Show>
    </section>
  );
};

/** The fixed jobs of other machines: their latest runs, and Off for each. */
const JobsView: Component<{ jobs: SudoJobs; now: number }> = (props) => {
  const [jobs, setJobs] = createSignal<Job[]>([]);
  const [read, setRead] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [open, setOpen] = createSignal<string[]>([]);
  let shown: Job[] = [];
  let text = '';
  let latest = 0;

  createEffect(
    () => ({ items: props.jobs.items, loaded: props.jobs.loaded }),
    ({ items, loaded }) => {
      const mine = ++latest;
      void readJobs(items, shown).then((next) => {
        if (mine !== latest) return;
        // The same again stays as it is on the page, with whatever has the focus.
        const now = JSON.stringify(next);
        if (now !== text) setJobs((shown = next));
        text = now;
        setRead(loaded);
      });
    },
  );

  onSettled(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    const look = async () => {
      await loadSudoJobs().catch((e: unknown) => console.error('fixed jobs:', e));
      if (!gone) timer = setTimeout(() => void look(), shown.some((j) => j.waiting) ? WAITING_REFRESH_MS : REFRESH_MS);
    };
    void look();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  });

  const found = createMemo(() => findJobs(jobs(), query()));
  const machines = createMemo(() => [...new Set(found().map((j) => j.machine))]);
  const toggle = (item: string) =>
    setOpen((all) => (all.includes(item) ? all.filter((i) => i !== item) : [...all, item]));

  return (
    <>
      <header class="sudo-header">
        <h1>Fixed jobs</h1>
        <p class="sudo-meta">
          Commands that agents can start or ask for on each machine. This is what each machine last reported.
        </p>
        <Show when={jobs().length > FEW_JOBS}>
          <div class="sudo-search">
            <void-input
              type="search"
              aria-label="Search jobs"
              placeholder="Search machines and jobs"
              ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))}
            />
          </div>
        </Show>
      </header>
      <div class="sudo-body">
        <Show when={props.jobs.failed}>
          <p class="sudo-error" role="alert">
            {props.jobs.failed} {jobs().length > 0 ? 'What you see may be out of date.' : 'Trying again…'}
          </p>
        </Show>
        <Show
          when={found().length > 0}
          fallback={
            <Show when={!props.jobs.failed || jobs().length > 0}>
              <p class="sudo-empty">
                {!read() ? 'Loading…' : jobs().length > 0 ? 'No job matches.' : 'No machine has reported a fixed job.'}
              </p>
            </Show>
          }
        >
          <For each={machines()}>
            {(machine) => (
              <section class="sudo-machine" data-machine-jobs={machine}>
                <h2><Plain text={machine} /></h2>
                <For each={found().filter((j) => j.machine === machine)} keyed={(j) => j.item}>
                  {(job) => (
                    <JobCard
                      job={job()}
                      now={props.now}
                      sending={props.jobs.sending.includes(job().item)}
                      notSent={props.jobs.not_sent[job().item]}
                      all={open().includes(job().item)}
                      onAll={() => toggle(job().item)}
                    />
                  )}
                </For>
              </section>
            )}
          </For>
        </Show>
      </div>
      <footer class="sudo-footer">
        <void-button variant="ghost" ref={voidOn('void-button', 'void-click', () => void showSudoRequest(null))}>
          All Requests
        </void-button>
      </footer>
    </>
  );
};

export default JobsView;
