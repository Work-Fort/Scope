// SPDX-License-Identifier: Apache-2.0
/**
 * The user's forts and the way from one to another.
 *
 * Everything in the page belongs to one fort: the micro-UIs and what they hold in
 * memory, the services, the bell, badges and theme. So another fort is opened with a new
 * document, never by the router: nothing of the earlier one can be left in it.
 *
 * In the apps the host lists the forts and is told which one the page shows
 * (`go/scope/internal/host/forts.go`). In a browser the server's configuration has them.
 */
import { createSyncSignal } from './sync-signal';
import { fetchForts, fetchServices, type FortInfo } from './api';
import { hostHas, invokeHost } from './host';
import { clearCatalogInstalls } from './catalog-installs';
import { clearFortLocation } from './last-location';
import { applyFortIcon, forgetFortIcon } from './fort-icon';
import { endOutboxes } from './outbox';
import { hasPendingWork } from './updates';
import { confirmUnsent } from '../stores/unsent';

/** From this many forts on, the list has a search field. */
export const FORT_SEARCH_MIN = 8;

const [fortList, setFortList] = createSyncSignal<FortInfo[]>([]);
export const forts = fortList;

/** Forts can be added, renamed and removed here; not in a browser. */
export const canManageForts = (): boolean => hostHas('add_fort');

/** What to call a fort. Its key only until the list is there. */
export const fortLabel = (fort: string): string => fortList().find((f) => f.name === fort)?.label || fort;

/** Reads the list again. On failure the last one stays. */
export async function loadForts(): Promise<FortInfo[]> {
  const list = await fetchForts();
  if (!Array.isArray(list)) return fortList();
  for (const f of list) if (f.signed_in === false) forgetFortIcon(f.name);
  setFortList(list);
  return list;
}

/** The fort of a `/forts/<fort>/…` route, or null. */
export function fortInRoute(route: string): string | null {
  return /^\/?forts\/([^/?#]+)(?:[/?#]|$)/.exec(route.trim())?.[1] ?? null;
}

/**
 * `route` as one of `fort`. Services know their fort by a name of their own, or by none,
 * so what a notification of `fort` says about it never counts.
 */
export function routeInFort(route: string, fort: string): string {
  const rest = route.trim().replace(/^\/?forts\/[^/?#]+/, '');
  return `/forts/${fort}${rest === '' || /^[/?#]/.test(rest) ? rest : `/${rest}`}`;
}

// ---- Opening a fort ----

/** The query parameter that carries a route into the new document. */
const CARRIED_ROUTE_PARAM = 'open';

/** Reads the route that {@link openFort} left for this document, and takes it out of the address. */
function readCarriedRoute(): string {
  if (typeof window === 'undefined') return '';
  const url = new URL(window.location.href);
  const fort = /^\/forts\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  const route = url.searchParams.get(CARRIED_ROUTE_PARAM);
  if (!fort || route === null) return '';
  url.searchParams.delete(CARRIED_ROUTE_PARAM);
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  // Only in the fort that it is for.
  return fortInRoute(route) === fort ? route : '';
}

// Read when the page loads, before the router knows the address.
let carried = readCarriedRoute();

/** Takes the route that {@link openFort} left for this document, once. */
export function takeCarriedRoute(): string {
  const route = carried;
  carried = '';
  return route;
}

/** The one place that leaves the document; tests replace it. */
export const leave = { to: (href: string): void => window.location.assign(href) };

/**
 * Opens a fort where the user left it, or at `route`. It asks the fort nothing, so one
 * that is down opens as well.
 */
export function openFort(fort: string, route?: string): void {
  const carry = route ? `?${new URLSearchParams({ [CARRIED_ROUTE_PARAM]: routeInFort(route, fort) })}` : '';
  leave.to(`/forts/${fort}${carry}`);
}

/** A change of forts that waits for the user, as unsent text would be lost. */
const [waiting, setWaiting] = createSyncSignal<{ fort: string; route?: string } | null>(null);
export const waitingFort = waiting;
export const cancelWaitingFort = (): void => void setWaiting(null);
export function confirmWaitingFort(): void {
  const next = waiting();
  setWaiting(null);
  if (next) openFort(next.fort, next.route);
}

/**
 * Whether the page has text or work that another fort would lose, apart from what is in
 * `menu`. A page in front of a fort has only the sign-in, whose fields fill themselves.
 */
export const unsavedWork = (menu?: Element): boolean =>
  !document.querySelector('.fort-bar') && hasPendingWork(document, { except: menu });

/** {@link openFort}, but asks first when `unsaved` text would be lost. */
export function requestFort(fort: string, route: string | undefined, unsaved: boolean): void {
  if (unsaved) setWaiting({ fort, route });
  else openFort(fort, route);
}

/**
 * Tells the app which fort this page shows, before the page asks for anything of it.
 * Rejects when the fort was removed.
 */
export async function showFort(fort: string): Promise<void> {
  if (hostHas('switch_fort')) await invokeHost('switch_fort', { fort });
}

/**
 * For requests that name no fort in their path: which one this page shows. The app
 * answers for that one only. `scope-server` has a single fort.
 */
export function withFort(path: string, fort: string | null): string {
  if (!fort || !hostHas('switch_fort')) return path;
  return `${path}${path.includes('?') ? '&' : '?'}fort=${encodeURIComponent(fort)}`;
}

// ---- Connection ----

export type FortState = 'checking' | 'connected' | 'signed_out' | 'unreachable';

export const FORT_STATE_TEXT: Record<FortState, string> = {
  checking: 'Checking…',
  connected: 'Connected',
  signed_out: 'Signed out',
  unreachable: "Can't connect",
};

// One signal each: in a list of a thousand, an answer redraws one row.
type StateSignal = [() => FortState, (next: FortState) => unknown];
const states = new Map<string, StateSignal>();
function stateOf(fort: string): StateSignal {
  let signal = states.get(fort);
  if (!signal) states.set(fort, (signal = createSyncSignal<FortState>('checking')));
  return signal;
}
export const fortState = (fort: string): FortState => stateOf(fort)[0]();

const CHECK_TIMEOUT_MS = 8_000;
/** Forts asked at the same time: a long list must not flood the network. */
const CHECKS_AT_ONCE = 6;

async function reachable(fort: string): Promise<boolean> {
  const answer = hostHas('check_fort')
    ? invokeHost<{ reachable?: boolean } | null>('check_fort', { fort }).then((r) => r?.reachable === true, () => false)
    : fetchServices(fort).then(
        (answer) => {
          applyFortIcon(fort, answer.fort_icon);
          return answer.services.length > 0;
        },
        // It answers, but not to somebody who isn't signed in.
        (e: unknown) => /: 40[13]$/.test(e instanceof Error ? e.message : ''),
      );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CHECK_TIMEOUT_MS);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/** Asks one fort whether it is there. */
export async function checkFort(info: Pick<FortInfo, 'name' | 'signed_in'>): Promise<FortState> {
  const set = stateOf(info.name)[1];
  set('checking');
  const state = !(await reachable(info.name)) ? 'unreachable' : info.signed_in === false ? 'signed_out' : 'connected';
  set(state);
  return state;
}

/** Asks all of them, a few at a time. A slow one holds up nothing but its own state. */
export async function checkForts(list: readonly FortInfo[]): Promise<void> {
  const queue = [...list];
  await Promise.all(
    Array.from({ length: Math.min(CHECKS_AT_ONCE, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await checkFort(next);
    }),
  );
}

// ---- Changing the list ----

let addWanted = false;
/** Whether Settings > Forts is to open with the form for another fort. */
export const setAddWanted = (wanted: boolean): void => void (addWanted = wanted);
/** Reads that, once. */
export function takeAddWanted(): boolean {
  const wanted = addWanted;
  addWanted = false;
  return wanted;
}

/** Returns the key of the new fort. */
export async function addFort(name: string, url: string): Promise<string> {
  const { fort } = await invokeHost<{ fort: string }>('add_fort', { name, url });
  return fort;
}

export async function renameFort(fort: string, name: string): Promise<void> {
  await invokeHost('rename_fort', { fort, name });
  await loadForts();
}

/**
 * Signs out of a fort and deletes what this device has of it. Returns the fort that the app
 * shows then, or null when messages wait to be sent and the user kept them. `discard`: how
 * many the user has agreed to lose already.
 */
export async function removeFort(fort: string, discard = 0): Promise<string | null> {
  let shown: string;
  for (;;) {
    const answer = await invokeHost<{ fort: string } | { waiting: number }>('remove_fort', discard ? { fort, discard } : { fort });
    if (!('waiting' in answer)) {
      shown = answer.fort;
      break;
    }
    discard = answer.waiting;
    if (!(await confirmUnsent('remove', discard, fortLabel(fort)))) return null;
  }
  endOutboxes(fort);
  clearFortLocation(fort);
  clearCatalogInstalls(fort);
  forgetFortIcon(fort);
  return shown;
}

/** Test helper. */
export function resetFortsForTests(): void {
  setFortList([]);
  states.clear();
  setWaiting(null);
}
