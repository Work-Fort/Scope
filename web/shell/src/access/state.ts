// SPDX-License-Identifier: Apache-2.0
/** One service's policy while its editor is open: what is saved, the draft, and whether it can be saved. */
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { Bundle, Policy, PolicyRevision } from '@workfort/proto';
import {
  AccessError, askWriting, getBundles, getCapabilities, getDirectory, getPolicy,
} from './api';
import { buildWorld, countChanges, diffPolicies, toService, type DiffGroup, type Source, type World } from './model';

interface Loaded {
  source: Omit<Source, 'policy'>;
  policy: Policy;
  revision?: PolicyRevision;
  /** Why nothing can be changed, or undefined when it can. */
  lock?: string;
  /** False when the service can't use Hive's bundles, so they give nothing in it. */
  takesBundles: boolean;
  /** What couldn't be loaded, so that the answers may be incomplete. */
  gaps: string[];
}

/** Unsaved changes outlive leaving the page, as long as nobody saved in between. */
const drafts = new Map<string, { revision?: bigint; policy: Policy }>();

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');
const orGap = <T,>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> => p.catch((e) => {
  if (signal.aborted) throw e;
  return undefined;
});

/** `supported` is what the service's capabilities say about bundles. An older one doesn't say, and is counted as taking them unless it refuses them. */
async function writingOf(
  base: string, label: string, policy: Policy, bundles: Bundle[], canReplace: boolean, supported: boolean | undefined,
): Promise<{ lock?: string; takesBundles: boolean }> {
  const assumed = supported ?? true;
  if (!canReplace) return { lock: `You can see who has access to ${label}, but not change it.`, takesBundles: assumed };
  try {
    const { saves, takesBundles } = await askWriting(base, policy, supported === undefined ? bundles : []);
    return { lock: saves ? undefined : `You can look at everything here. ${label} can’t save changes from this page yet.`, takesBundles: takesBundles ?? assumed };
  } catch {
    return { lock: `Scope couldn’t check whether ${label} can save changes, so nothing can be changed for now.`, takesBundles: assumed };
  }
}

async function load(fort: string, base: string, label: string, signal: AbortSignal): Promise<Loaded> {
  const [capabilities, answer, hive, directory] = await Promise.all([
    getCapabilities(base, signal), getPolicy(base, signal),
    orGap(getBundles(fort, signal), signal), orGap(getDirectory(fort, signal), signal),
  ]);
  const { snapshot } = answer;
  if (!snapshot?.policy) throw new AccessError(200, `${label} can’t show its saved access in a readable form.`);
  const { lock, takesBundles } = await writingOf(base, label, snapshot.policy, hive?.bundles ?? [], answer.canReplace, capabilities.bundlesSupported);
  return {
    source: { service: toService(label, capabilities), bundles: hive?.bundles ?? [], central: takesBundles ? hive?.assignments ?? [] : [], directory },
    policy: snapshot.policy,
    revision: snapshot.revision,
    lock,
    takesBundles,
    gaps: [
      ...(hive ? [] : ['Bundles from Hive couldn’t be loaded, so access they give is missing here.']),
      ...(directory ? [] : ['Teams couldn’t be loaded from Hive, so access through a team is missing here.']),
    ],
  };
}

export interface PolicyState {
  error: Accessor<AccessError | null>;
  loaded: Accessor<Loaded | null>;
  /** The draft, worked out. Null until loaded. */
  world: Accessor<World | null>;
  changes: Accessor<DiffGroup[]>;
  count: Accessor<number>;
  change: (policy: Policy) => void;
  discard: () => void;
  /** Loads again. The draft stays unless someone else saved in the meantime. */
  reload: () => void;
}

export function createPolicyState(input: () => { fort: string; base: string; label: string }): PolicyState {
  const [loaded, setLoaded] = createSignal<Loaded | null>(null);
  const [draft, setDraft] = createSignal<Policy | null>(null);
  const [error, setError] = createSignal<AccessError | null>(null);
  const [attempt, setAttempt] = createSignal(0);
  const base = createMemo(() => input().base);

  createEffect(
    () => ({ base: base(), attempt: attempt() }),
    () => {
      const abort = new AbortController();
      const { fort, base: url, label } = input();
      load(fort, url, label, abort.signal).then(
        (next) => {
          if (abort.signal.aborted) return;
          const kept = drafts.get(url);
          const same = !next.lock && kept?.revision === next.revision?.revision;
          if (!same) drafts.delete(url);
          setDraft(same && kept ? kept.policy : next.policy);
          setLoaded(next);
          setError(null);
        },
        (e) => {
          if (abort.signal.aborted) return;
          setLoaded(null);
          setError(e instanceof AccessError ? e : new AccessError(0, errorText(e)));
        },
      );
      return () => abort.abort();
    },
  );

  const world = createMemo(() => {
    const [now, policy] = [loaded(), draft()];
    return now && policy ? buildWorld({ ...now.source, policy }) : null;
  });
  const changes = createMemo(() => {
    const [now, w] = [loaded(), world()];
    return now && w ? diffPolicies(w, now.policy, w.policy) : [];
  });
  const count = createMemo(() => countChanges(changes()));
  // A closed tab loses the draft, so the browser asks first.
  const warn = (e: BeforeUnloadEvent) => { if (count()) e.preventDefault(); };
  window.addEventListener('beforeunload', warn);
  onCleanup(() => window.removeEventListener('beforeunload', warn));

  return {
    error, loaded, world, changes, count,
    change: (policy) => {
      const now = loaded();
      if (!now || now.lock) return;
      drafts.set(input().base, { revision: now.revision?.revision, policy });
      setDraft(policy);
    },
    discard: () => {
      drafts.delete(input().base);
      setDraft(loaded()?.policy ?? null);
    },
    reload: () => setAttempt((n) => n + 1),
  };
}
