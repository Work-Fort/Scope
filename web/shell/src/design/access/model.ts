// SPDX-License-Identifier: Apache-2.0
import { createSignal } from 'solid-js';
import {
  BUNDLES, HISTORY, HOLDERS, SERVICES,
  type Bundle, type Capability, type Entry, type Holder, type HolderKind, type Scope, type Service, type ServiceId, type Version,
} from './data';

export const KINDS: Array<{ kind: HolderKind; label: string; one: string }> = [
  { kind: 'team', label: 'Teams', one: 'Team' },
  { kind: 'person', label: 'People', one: 'Person' },
  { kind: 'agent', label: 'Agents', one: 'Agent' },
];

// Looked up by id everywhere, so indexed once.
const byId = new Map(HOLDERS.map((h) => [h.id, h]));
const teamsByMember = new Map<string, Holder[]>();
for (const team of HOLDERS) {
  for (const id of team.members ?? []) teamsByMember.set(id, [...(teamsByMember.get(id) ?? []), team]);
}
export const holder = (id: string): Holder => byId.get(id)!;
export const teamsOf = (id: string): Holder[] => teamsByMember.get(id) ?? [];
export const service = (id: ServiceId): Service => SERVICES.find((s) => s.id === id)!;
export const capability = (s: Service, id: string): Capability => s.capabilities.find((c) => c.id === id)!;

export function groupsOf<T extends { group: string }>(items: T[]): Array<{ group: string; items: T[] }> {
  const names = [...new Set(items.map((i) => i.group))];
  return names.map((group) => ({ group, items: items.filter((i) => i.group === group) }));
}

// --- Search -----------------------------------------------------------------

const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** Every word has to appear, in any order; accents and case don't matter. */
export function matcher(query: string): (text: string) => boolean {
  const words = plain(query).split(/\s+/).filter(Boolean);
  return (text) => { const t = plain(text); return words.every((w) => t.includes(w)); };
}
const holderText = new Map(HOLDERS.map((h) => [h.id, plain(h.name)]));
const teamText = new Map(HOLDERS.map((h) => [h.id, plain([h.name, ...teamsOf(h.id).map((t) => t.name)].join(' '))]));
/** Finds names, and people and agents by their team. Names that start with the query come first, teams' members last. */
export function findHolders(query: string, from: Holder[] = HOLDERS): Holder[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (!words.length) return from;
  const ranks: Holder[][] = [[], [], []];
  for (const h of from) {
    const name = holderText.get(h.id)!;
    if (words.every((w) => name.includes(w))) ranks[name.startsWith(words[0]!) ? 0 : 1]!.push(h);
    else if (words.every((w) => teamText.get(h.id)!.includes(w))) ranks[2]!.push(h);
  }
  return ranks.flat();
}
export const aboutHolder = (h: Holder): string => {
  if (h.kind === 'team') return `Team, ${plural(h.members!.length, 'member')}`;
  const [first, ...more] = teamsOf(h.id);
  const kind = KINDS.find((k) => k.kind === h.kind)!.one;
  return first ? `${kind}, ${first.name}${more.length ? ` and ${more.length} more` : ''}` : `${kind}, no team`;
};

// --- Where ------------------------------------------------------------------

const scopeId = (s: Scope) => Object.keys(s).sort().map((k) => `${k}=${s[k]}`).join('&');
export const entryId = (x: Entry) => `${x.holder}|${x.capability ?? ''}|${x.bundle ?? ''}|${scopeId(x.scope)}`;
export const same = (a: Entry, z: Entry) => entryId(a) === entryId(z);
export const isLimited = (s: Scope) => Object.keys(s).length > 0;
/** Drops empty fields: an empty field means everything. */
export const cleanScope = (s: Scope): Scope =>
  Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v && v !== '*'));
/** "payments-api, release/*", or "Everywhere". Names only the keys the capability has. */
export function scopeText(s: Service, scope: Scope, keys = s.scopeKeys.map((k) => k.key)): string {
  if (!isLimited(scope)) return `Everywhere in ${s.name}`;
  return s.scopeKeys.filter((k) => keys.includes(k.key))
    .map((k) => (scope[k.key] ? `${k.label.toLowerCase()} ${scope[k.key]}` : k.all)).join(', ');
}
const patterns = new Map<string, RegExp>();
/** `*` stands for any text, as in the services' own patterns. */
export function matches(pattern: string, value: string): boolean {
  if (!pattern.includes('*')) return pattern === value;
  let re = patterns.get(pattern);
  if (!re) {
    re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    patterns.set(pattern, re);
  }
  return re.test(value);
}
/** A grant covers a place when each of its limits matches it. An unanswered key asks about everything. */
export const covers = (grant: Scope, asked: Scope) =>
  Object.entries(grant).every(([k, p]) => asked[k] !== undefined && matches(p, asked[k]!));
/** The contract: a limit the capability doesn't have means the grant doesn't apply to it. */
export const fits = (c: Capability, scope: Scope) => Object.keys(scope).every((k) => c.scopes.includes(k));

// --- State ------------------------------------------------------------------

/** One reason a holder has a capability: the layer it comes from, and the team it came through. */
export interface Reason {
  capability: string;
  scope: Scope;
  bundle?: Bundle;
  team?: Holder;
  /** Set in this service. Missing: the bundle was given in Hive. */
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
export function limitEntry(id: ServiceId, entry: Entry, scope: Scope) {
  setDraft((d) => {
    const moved = { ...entry, scope };
    const rest = d[id].filter((x) => !same(x, moved) || same(x, entry));
    return { ...d, [id]: rest.map((x) => (same(x, entry) ? moved : x)) };
  });
}
export function save(id: ServiceId, note: string, next = draft()[id]) {
  setHistory((h) => ({
    ...h,
    [id]: [...h[id], {
      number: h[id].at(-1)!.number + 1, by: 'You', at: '2026-12-21T16:00:00Z', note: note || 'No note', entries: next,
    }],
  }));
  setEntries(id, next);
}

// --- Who has what -----------------------------------------------------------

type Index = Map<string, Reason[]>;
const cache = new Map<ServiceId, { entries: Entry[]; bundles: Bundle[]; index: Index }>();
/** What each holder was given itself. Built once per change, so 1,200 lookups stay cheap. */
function directIndex(id: ServiceId): Index {
  const [now, sets] = [entries(id), bundles()];
  const hit = cache.get(id);
  if (hit && hit.entries === now && hit.bundles === sets) return hit.index;
  const s = service(id);
  const caps = new Map(s.capabilities.map((c, i) => [c.id, { c, i }]));
  const index: Index = new Map();
  const put = (who: string, r: Reason) => {
    const list = index.get(who);
    if (list) list.push(r); else index.set(who, [r]);
  };
  for (const entry of now) {
    if (entry.capability) {
      put(entry.holder, { capability: entry.capability, scope: entry.scope, entry });
      continue;
    }
    const bundle = sets.find((x) => x.id === entry.bundle)!;
    for (const c of bundle.capabilities[id]) {
      if (fits(caps.get(c)!.c, entry.scope)) put(entry.holder, { capability: c, scope: entry.scope, entry, bundle });
    }
  }
  for (const bundle of sets) {
    for (const who of bundle.holders) for (const c of bundle.capabilities[id]) put(who, { capability: c, scope: {}, bundle });
  }
  for (const list of index.values()) list.sort((a, z) => caps.get(a.capability)!.i - caps.get(z.capability)!.i);
  cache.set(id, { entries: now, bundles: sets, index });
  return index;
}
export const direct = (id: ServiceId, who: string): Reason[] => directIndex(id).get(who) ?? [];
/** Everything a holder ends up with, including through its teams. */
export const effective = (id: ServiceId, who: string): Reason[] => [
  ...direct(id, who),
  ...teamsOf(who).flatMap((team) => direct(id, team.id).map((r) => ({ ...r, team }))),
];
/** Teams, people and agents with something set in this service. */
export const setHere = (id: ServiceId): Holder[] => {
  const ids = new Set(entries(id).map((x) => x.holder));
  return HOLDERS.filter((h) => ids.has(h.id));
};
/** Where access comes from, in the same words on every screen. */
export const sourceName = (s: Service, r: Reason) =>
  r.bundle ? `${r.bundle.name} bundle, ${r.entry ? `set in ${s.name}` : 'from Hive'}` : `Set in ${s.name}`;

// --- Differences ------------------------------------------------------------

export interface DiffLine { kind: 'add' | 'del'; text: string; mark: string }
export interface DiffGroup { title: string; lines: DiffLine[] }

export const entryLabel = (s: Service, x: Entry) => (x.bundle
  ? `${BUNDLES.find((b) => b.id === x.bundle)!.name} bundle`
  : capability(s, x.capability!).label);
const entryKeys = (s: Service, x: Entry) => (x.bundle ? undefined : capability(s, x.capability!).scopes);
export const entryWhere = (s: Service, x: Entry) => scopeText(s, x.scope, entryKeys(s, x));

/** The difference between two sets of entries, one group per holder that changed. */
export function diffEntries(s: Service, before: Entry[], after: Entry[]): DiffGroup[] {
  if (before === after) return [];
  const [was, now] = [new Set(before.map(entryId)), new Set(after.map(entryId))];
  const groups = new Map<string, DiffLine[]>();
  const put = (x: Entry, kind: 'add' | 'del') => {
    const line = { kind, text: `${entryLabel(s, x)}: `, mark: entryWhere(s, x) };
    groups.set(x.holder, [...(groups.get(x.holder) ?? []), line]);
  };
  for (const x of before) if (!now.has(entryId(x))) put(x, 'del');
  for (const x of after) if (!was.has(entryId(x))) put(x, 'add');
  return [...groups].map(([id, lines]) => ({ title: holder(id).name, lines }));
}
export function diffBundles(before: Bundle[], after: Bundle[]): DiffGroup[] {
  return after.flatMap((b, i) => {
    const old = before[i]!;
    if (old === b) return [];
    const compare = (was: string[], now: string[], text: (id: string) => [string, string]) => [
      ...was.filter((id) => !now.includes(id)).map((id): DiffLine => ({ kind: 'del', text: text(id)[0], mark: text(id)[1] })),
      ...now.filter((id) => !was.includes(id)).map((id): DiffLine => ({ kind: 'add', text: text(id)[0], mark: text(id)[1] })),
    ];
    const lines = [
      ...compare(old.holders, b.holders, (id) => ['Given to ', holder(id).name]),
      ...SERVICES.flatMap((s) => compare(old.capabilities[s.id], b.capabilities[s.id], (id) => [`${s.name}: `, capability(s, id).label])),
    ];
    return lines.length ? [{ title: `${b.name} bundle`, lines }] : [];
  });
}
export const countChanges = (groups: DiffGroup[]) => groups.reduce((n, g) => n + g.lines.length, 0);

export const number = (n: number) => n.toLocaleString('en-GB');
export const plural = (n: number, one: string, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
export const when = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(iso));
