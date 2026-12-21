// SPDX-License-Identifier: Apache-2.0
import { createSignal } from 'solid-js';
import {
  BUNDLES, HISTORY, HOLDERS, SERVICES,
  type Bundle, type Capability, type Entry, type Holder, type HolderKind, type Service, type ServiceId, type Version,
} from './data';

export const KINDS: Array<{ kind: HolderKind; label: string; one: string }> = [
  { kind: 'team', label: 'Teams', one: 'Team' },
  { kind: 'person', label: 'People', one: 'Person' },
  { kind: 'agent', label: 'Agents', one: 'Agent' },
];

export const holder = (id: string): Holder => HOLDERS.find((h) => h.id === id)!;
export const service = (id: ServiceId): Service => SERVICES.find((s) => s.id === id)!;
export const capability = (s: Service, id: string): Capability => s.capabilities.find((c) => c.id === id)!;
export const teamsOf = (id: string): Holder[] => HOLDERS.filter((h) => h.members?.includes(id));

export function groupsOf<T extends { group: string }>(items: T[]): Array<{ group: string; items: T[] }> {
  const names = [...new Set(items.map((i) => i.group))];
  return names.map((group) => ({ group, items: items.filter((i) => i.group === group) }));
}

export const same = (a: Entry, b: Entry) =>
  a.holder === b.holder && a.capability === b.capability && a.place === b.place;

/** One reason a holder has a capability: the layer it comes from, and the team it came through. */
export interface Reason {
  capability: string;
  place: string;
  bundle?: Bundle;
  team?: Holder;
  entry?: Entry;
}

const [history, setHistory] = createSignal(HISTORY);
const live = (h: Record<ServiceId, Version[]>) =>
  Object.fromEntries(SERVICES.map((s) => [s.id, h[s.id].at(-1)!.entries])) as Record<ServiceId, Entry[]>;
const [draft, setDraft] = createSignal(live(HISTORY));
const [savedBundles, setSavedBundles] = createSignal(BUNDLES);
const [bundles, setBundles] = createSignal(BUNDLES);

export { bundles, savedBundles, setBundles, setSavedBundles };
export const versions = (id: ServiceId) => history()[id];
export const saved = (id: ServiceId): Entry[] => history()[id].at(-1)!.entries;
export const entries = (id: ServiceId): Entry[] => draft()[id];
export const setEntries = (id: ServiceId, next: Entry[]) => setDraft((d) => ({ ...d, [id]: next }));
export const isNew = (id: ServiceId, entry: Entry) => !saved(id).some((s) => same(s, entry));

export function addEntries(id: ServiceId, added: Entry[]) {
  setDraft((d) => ({ ...d, [id]: [...d[id], ...added.filter((a) => !d[id].some((x) => same(x, a)))] }));
}
export function removeEntry(id: ServiceId, gone: Entry) {
  setDraft((d) => ({ ...d, [id]: d[id].filter((x) => !same(x, gone)) }));
}
export function movePlace(id: ServiceId, entry: Entry, place: string) {
  setDraft((d) => ({ ...d, [id]: d[id].map((x) => (same(x, entry) ? { ...x, place } : x)) }));
}
export function save(id: ServiceId, note: string) {
  const next = draft()[id];
  setHistory((h) => ({
    ...h,
    [id]: [...h[id], {
      number: h[id].at(-1)!.number + 1, by: 'You', at: '2026-12-21T16:00:00Z', note: note || 'No note', entries: next,
    }],
  }));
}

/** What a holder was given directly: its bundles, then entries of the service itself. */
export function direct(id: ServiceId, who: string, team?: Holder): Reason[] {
  const order = service(id).capabilities.map((c) => c.id);
  const byOrder = (a: Reason, b: Reason) => order.indexOf(a.capability) - order.indexOf(b.capability);
  const inherited = bundles()
    .filter((b) => b.holders.includes(who))
    .flatMap((bundle) => bundle.capabilities[id].map((c): Reason => ({ capability: c, place: '', bundle, team })));
  const local = entries(id)
    .filter((x) => x.holder === who)
    .map((entry): Reason => ({ capability: entry.capability, place: entry.place, entry, team }));
  return [...inherited.sort(byOrder), ...local.sort(byOrder)];
}
/** Everything a person or agent ends up with, including through their teams. */
export const effective = (id: ServiceId, who: string): Reason[] => [
  ...direct(id, who),
  ...teamsOf(who).flatMap((t) => direct(id, t.id, t)),
];

export interface DiffLine { kind?: 'add' | 'del'; text: string; mark: string }
export interface DiffGroup { title: string; lines: DiffLine[]; }

export const placeText = (s: Service, place: string) => (place ? place : `all of ${s.name}`);

/** The difference between two sets of entries, one group per holder that changed. */
export function diffEntries(s: Service, before: Entry[], after: Entry[]): DiffGroup[] {
  return HOLDERS.flatMap((h) => {
    const lines = s.capabilities.flatMap((c): DiffLine[] => {
      const mine = (list: Entry[]) => list.filter((x) => x.holder === h.id && x.capability === c.id);
      const line = (x: Entry, kind?: 'add' | 'del'): DiffLine => ({
        kind, text: `${c.label} in `, mark: placeText(s, x.place),
      });
      const [was, now] = [mine(before), mine(after)];
      return [
        ...was.filter((x) => now.some((y) => same(x, y))).map((x) => line(x)),
        ...was.filter((x) => !now.some((y) => same(x, y))).map((x) => line(x, 'del')),
        ...now.filter((x) => !was.some((y) => same(x, y))).map((x) => line(x, 'add')),
      ];
    });
    return lines.some((l) => l.kind) ? [{ title: h.name, lines }] : [];
  });
}
export function diffBundles(before: Bundle[], after: Bundle[]): DiffGroup[] {
  return after.flatMap((b, i) => {
    const old = before[i]!;
    const compare = (was: string[], now: string[], all: string[], text: (id: string) => [string, string]) =>
      all.flatMap((id): DiffLine[] => {
        const [a, z] = [was.includes(id), now.includes(id)];
        if (a === z) return [];
        const [head, mark] = text(id);
        return [{ kind: z ? 'add' : 'del', text: head, mark }];
      });
    const lines = [
      ...compare(old.holders, b.holders, HOLDERS.map((h) => h.id), (id) => ['Given to ', holder(id).name]),
      ...SERVICES.flatMap((s) => compare(
        old.capabilities[s.id], b.capabilities[s.id], s.capabilities.map((c) => c.id),
        (id) => [`${s.name}: `, capability(s, id).label],
      )),
    ];
    return lines.length ? [{ title: `${b.name} bundle`, lines }] : [];
  });
}
export const countChanges = (groups: DiffGroup[]) =>
  groups.reduce((n, g) => n + g.lines.filter((l) => l.kind).length, 0);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const when = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(iso));
