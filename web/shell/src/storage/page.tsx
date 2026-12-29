// SPDX-License-Identifier: Apache-2.0
/** Storage (`/forts/:fort/storage`): what the Fort stores, by the service that keeps it. */
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack, type Component } from 'solid-js';
import { useNavigate, useParams } from '@solidjs/router';
import type { StorageBucket } from '@workfort/proto';
import { Button } from '../access/parts';
import { services } from '../stores/services';
import { fortWide, getUsage, loadUsage, UsageError } from './api';
import { addUp, asOf, bucketKey, bytesText, countOf, gap, quota, type Answer, type Metric, type Sum } from './model';

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** The services by name while they are few; the notice above names them all. */
const names = (sum: Sum) => (sum.missing.length > 4 ? `${sum.missing.length} services` : sum.missing.map((m) => m.label).join(', '));
const list = new Intl.ListFormat('en', { type: 'conjunction' });

const Figure: Component<{ metric: string; label: string; about: string; sum: Sum }> = (props) => (
  <void-figure data-metric={props.metric}>
    <span data-void-type="label">{props.label}</span>
    <span data-void-type="value">
      {bytesText(props.sum.bytes)}
      <Show when={props.sum.bytes !== undefined && props.sum.missing.length > 0}>{' '}<span data-void-type="unit">known</span></Show>
    </span>
    <span data-void-type="caption">{props.about}</span>
    <Show when={props.sum.missing.length > 0}>
      <span data-void-type="caption" data-missing>Incomplete without {names(props.sum)}</span>
    </Show>
  </void-figure>
);

/** The buckets of one service that the viewer may read. They can share objects, so they are never added up. */
const Buckets: Component<{ fort: string; answer: Answer }> = (props) => {
  // The section is made anew for each answer, so its first page is what it starts from.
  const { fort, answer } = untrack(() => ({ fort: props.fort, answer: props.answer }));
  const [rows, setRows] = createSignal<StorageBucket[]>(answer.usage!.buckets);
  const [next, setNext] = createSignal(answer.usage!.nextPageToken);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  let gone = false;
  onCleanup(() => { gone = true; });

  const more = async () => {
    const token = next();
    setBusy(true);
    setError('');
    try {
      const page = await getUsage(fort, answer.service, token);
      if (gone) return;
      const seen = new Set(rows().map(bucketKey));
      setRows([...rows(), ...page.buckets.filter((b) => !seen.has(bucketKey(b)))]);
      setNext(page.nextPageToken === token ? '' : page.nextPageToken);
    } catch (e) {
      if (gone) return;
      setError(e instanceof UsageError && e.status === 400
        ? 'This list is out of date. Refresh the page’s figures to start again.'
        : 'The next entries didn’t load. Try again.');
    } finally {
      if (!gone) setBusy(false);
    }
  };

  return (
    <void-section data-buckets={answer.service}>
      <void-section-head>
        <h2>Largest in {answer.label}</h2>
        <p>
          Only what you can see. Entries can share files, so they don’t add up to a total.
          <Show when={answer.usage!.visibleLiveBytes !== undefined}>
            {' '}Together, what you can see uses {bytesText(answer.usage!.visibleLiveBytes)}.
          </Show>
        </p>
      </void-section-head>
      <void-table stack="40rem" aria-label={`Largest in ${answer.label}`}>
        <table>
          <thead><tr>
            <th data-stack="title">Name</th><th>Kind</th><th data-align="end">Live usage</th><th data-align="end">Estimated reclaimable</th>
          </tr></thead>
          <tbody>
            <For each={rows()}>
              {(b) => (
                <tr>
                  <td class="storage-name">{b.name || b.id}</td>
                  <td>{b.kind}</td>
                  <td data-align="end">{bytesText(b.liveBytes)}</td>
                  <td data-align="end">{b.estimatedReclaimableBytes === undefined ? 'Not given' : bytesText(b.estimatedReclaimableBytes)}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </void-table>
      <Show when={error()}>
        <void-alert color="error"><void-alert-description>{error()}</void-alert-description></void-alert>
      </Show>
      <Show when={next()}>
        <div><Button size="sm" disabled={busy()} label={`Show more of ${answer.label}`} onPress={() => void more()}>{busy() ? 'Loading…' : 'Show more'}</Button></div>
      </Show>
    </void-section>
  );
};

export interface StorageViewProps {
  fort: string;
  answers: Answer[];
  /** When the answers came. */
  now: number;
  /** The Fort's storage allowance in bytes; null while no service publishes one. */
  allowanceBytes: bigint | null;
  /** The start of a service's own app, where its cleanup is; undefined when it can't be opened. */
  servicePath: (service: string) => string | undefined;
  onOpen: (path: string) => void;
}

export const StorageView: Component<StorageViewProps> = (props) => {
  const sum = (metric: Metric) => createMemo(() => addUp(props.answers, metric, props.now));
  const live = sum('liveBytes');
  const reclaimable = sum('estimatedReclaimableBytes');
  const pending = sum('pendingGcBytes');
  const backups = sum('lockedBackupBytes');
  const partial = () => live().missing.length > 0;
  // Discovery doesn't say who stores objects, so these may have nothing to report. They still aren't known to have none.
  const silent = createMemo(() => props.answers.filter((a) => a.failure === 'not_served'));
  const reporting = createMemo(() => props.answers.filter((a) => a.failure !== 'not_served'));
  const gaps = () => live().missing.filter((m) => !silent().some((a) => a.service === m.service));
  const use = createMemo(() => quota(live().bytes, props.allowanceBytes));
  const share = () => `${partial() ? 'Known live usage' : 'Live usage'} is ${use()!.percent}% of the allowance of ${bytesText(use()!.allowance)}.`;
  const allowanceText = () => {
    if (use()) return `${share()}${partial() ? ' The real share may differ.' : ''}`;
    return props.allowanceBytes ? `The allowance is ${bytesText(props.allowanceBytes)}.` : 'No storage allowance is configured for this Fort.';
  };

  return (
    <>
      <Show when={use() && use()!.level !== 'ok'}>
        <void-alert color={use()!.level === 'critical' ? 'error' : 'warning'} data-quota={use()!.level}>
          <void-alert-title>
            {use()!.percent >= 100 ? 'The storage allowance is used up' : use()!.level === 'critical' ? 'Storage is almost full' : 'Storage is filling up'}
          </void-alert-title>
          <void-alert-description>{share()} Clean up what you no longer need, or raise the allowance.</void-alert-description>
        </void-alert>
      </Show>
      <Show when={partial()}>
        <void-alert color="caution" data-incomplete>
          <void-alert-title>The Fort’s total is incomplete</void-alert-title>
          <void-alert-description>
            <ul class="storage-gaps">
              <For each={gaps()}>{(m) => <li data-gap={m.service}><strong>{m.label}</strong> {m.why}.</li>}</For>
              <Show when={silent().length > 0}>
                <li data-silent>
                  <strong>{list.format(silent().map((a) => a.label))}</strong> {silent().length === 1 ? 'doesn’t' : 'don’t'} report storage. Anything stored there isn’t counted.
                </li>
              </Show>
            </ul>
          </void-alert-description>
        </void-alert>
      </Show>

      <void-section>
        <void-section-head>
          <h2>Fort total</h2>
          <Show when={partial()}><void-badge color="caution" data-incomplete-badge>Incomplete</void-badge></Show>
        </void-section-head>
        <void-figures>
          <Figure metric="live" label="Live usage" sum={live()} about="Counts toward the allowance." />
          <Figure metric="reclaimable" label="Estimated reclaimable" sum={reclaimable()} about="Part of live usage. An estimate, not a promise." />
          <Figure metric="pending" label="Pending GC" sum={pending()} about="Out of live usage, but not deleted from disk yet." />
          <Figure metric="backups" label="Locked backups" sum={backups()} about="Not in live usage. Cleanup doesn’t change them." />
        </void-figures>
        <div class="storage-allowance" data-allowance>
          <Show when={use()}>
            <void-progress
              prop:value={Math.min(use()!.percent, 100)} aria-label="Live usage against the allowance"
              color={use()!.level === 'critical' ? 'error' : use()!.level === 'warning' ? 'warning' : 'default'}
            />
          </Show>
          <p>{allowanceText()}</p>
        </div>
      </void-section>

      <void-section>
        <void-section-head>
          <h2>By service</h2>
          <p>Each file counts once, for the service that keeps it. Nothing is deleted from this page: a service that offers cleanup has it in its own app, with a preview first.</p>
        </void-section-head>
        <Show when={reporting().length > 0} fallback={<void-empty bordered size="sm"><h3>No service reports its storage yet</h3></void-empty>}>
        <void-table stack="60rem" aria-label="Storage by service">
          <table>
            <thead><tr>
              <th data-stack="title">Service</th><th data-align="end">Live usage</th><th data-align="end">Estimated reclaimable</th>
              <th data-align="end">Pending GC</th><th data-align="end">Locked backups</th><th>Counted</th><th data-stack="actions">App</th>
            </tr></thead>
            <tbody>
              <For each={reporting()}>
                {(a) => {
                  const cell = (metric: Metric) => <td data-align="end">{bytesText(countOf(a, metric))}</td>;
                  const why = () => gap(a, 'liveBytes', props.now);
                  const path = () => props.servicePath(a.service);
                  return (
                    <tr data-storage-service={a.service}>
                      <td>
                        {a.label}
                      </td>
                      {cell('liveBytes')}{cell('estimatedReclaimableBytes')}{cell('pendingGcBytes')}{cell('lockedBackupBytes')}
                      <td>
                        <void-row-text>
                          <void-state color={why() ? 'caution' : 'success'}>{why() ? 'Incomplete' : 'Complete'}</void-state>
                          <Show when={a.usage}><span data-void-type="caption">{when(asOf(a.usage!))}</span></Show>
                        </void-row-text>
                      </td>
                      <td>
                        <Show when={path()}>
                          <Button size="sm" label={`Open ${a.label}`} onPress={() => props.onOpen(path()!)}>Open service</Button>
                        </Show>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </void-table>
        </Show>
      </void-section>

      <For each={props.answers.filter((a) => a.usage?.buckets.length)}>
        {(a) => <Buckets fort={props.fort} answer={a} />}
      </For>
    </>
  );
};

/** `/forts/:fort/storage` */
export const StoragePage: Component = () => {
  const params = useParams<{ fort: string }>();
  const navigate = useNavigate();
  const [found, setFound] = createSignal<{ fort: string; answers: Answer[]; now: number }>();
  const [busy, setBusy] = createSignal(false);
  let run = 0;
  onCleanup(() => { run += 1; });

  const load = async (fort: string) => {
    const mine = ++run;
    setBusy(true);
    const answers = await loadUsage(fort, untrack(services));
    if (mine !== run) return;
    setFound({ fort, answers, now: Date.now() });
    setBusy(false);
  };
  // A string, so that the regular service poll only loads again when a service came or went.
  const owners = createMemo(() => (services().length === 0 ? '' : JSON.stringify([
    params.fort,
    ...fortWide(services()).map((s) => [s.name, s.connected]),
  ])));
  createEffect(owners, (key) => { if (key) void load(untrack(() => params.fort)); });

  const current = () => (found()?.fort === params.fort ? found() : undefined);
  // Neither the contract nor discovery says where a service's cleanup is, so this is only its start.
  const servicePath = (name: string) => {
    const s = services().find((x) => x.name === name && !x.project_id && x.connected && x.ui);
    return s?.route ? `/forts/${params.fort}${s.route}` : undefined;
  };

  return (
    <div class="storage-page">
      <void-page>
        <void-page-head flush>
          <h1>Storage</h1>
          <p>What this Fort stores, in the services that you can see.</p>
          <void-actions>
            <Button size="sm" disabled={busy() || !current()} onPress={() => void load(params.fort)}>{busy() ? 'Loading…' : 'Refresh'}</Button>
          </void-actions>
        </void-page-head>
        <Show when={current()} keyed fallback={<p role="status">Asking the Fort’s services what they store…</p>}>
          {(f) => (
            // No service publishes the Fort's allowance yet, and Scope never guesses one from a plan's name.
            <StorageView fort={f.fort} answers={f.answers} now={f.now} allowanceBytes={null} servicePath={servicePath} onOpen={(path) => navigate(path)} />
          )}
        </Show>
      </void-page>
    </div>
  );
};
