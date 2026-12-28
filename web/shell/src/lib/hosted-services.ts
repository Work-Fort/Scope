/**
 * Hosted services: the long-running services of Hive projects that Pylon lists
 * next to the fort's own apps. Pylon only sends those of projects the user can
 * access, so everything here is grouping and search, never an access check.
 */
import { fromWireJson, TeamDirectorySchema } from '@workfort/proto';
import type { ServiceInfo } from './api';
import { AppLaunchError, launchService } from './app-launch';
import { BrowserUnfitError } from './local-games';
import { isNativeApp } from './mobile';
import { createSyncSignal } from './sync-signal';
import { stripNulls } from './wire';
import { services } from '../stores/services';
import { addToast } from '../stores/toasts';

export const isHosted = (s: Pick<ServiceInfo, 'project_id'>): boolean => Boolean(s.project_id);
/** The fort's own services, without the projects'. */
export const fortServices = (): ServiceInfo[] => services().filter((s) => !isHosted(s));
export const hostedServices = (): ServiceInfo[] => services().filter(isHosted);

/**
 * Whether the user can open a hosted service, in its own browser tab. Pylon
 * decides: it names a route only when this user may launch the service now.
 */
export const canOpen = (s: ServiceInfo): boolean => s.enabled && isHosted(s) && Boolean(s.route_id);

/** Where a hosted service opens, for labels: "opens in a new tab". */
export const opensIn = (): string => (isNativeApp() ? 'your browser' : 'a new tab');

// --- Opening -----------------------------------------------------------------

/** What to tell the user when the service `label` didn't open. */
export function openProblem(label: string, e: unknown): string {
  if (e instanceof BrowserUnfitError) {
    return `${e.browser?.name ?? 'Your default browser'} can't safely open services on this computer. Make another browser your default, then try again.`;
  }
  switch (e instanceof AppLaunchError ? e.code : '') {
    case 'no_access':
      return `You can't open ${label}. It's gone, or you don't have access to it any more.`;
    case 'people_only':
      return `You can't open ${label}. Only signed-in people can, not services or agents.`;
    case 'unreachable':
      return `${label} didn't open, because the fort can't be reached. Check your connection, then try again.`;
    case 'upstream_unreachable':
      return `${label} isn't responding. Try again later.`;
    case 'rate_limited':
      return 'Too many services opened. Wait a moment, then try again.';
    case 'not_served':
      return `${label} can't be opened, because this fort isn't set up for it yet.`;
    case 'signed_out':
      return `${label} didn't open, because the fort didn't accept your sign-in. Sign in again, then try again.`;
    case 'unsafe_url':
      return `${label} wasn't opened, because its address isn't on this fort's domain for apps. Tell a fort operator.`;
    case 'tab_blocked':
      return 'Your browser blocked the new tab. Allow pop-ups for this site, then try again.';
    case 'browser_failed':
      return "Your browser couldn't be opened. Check that a default browser is set, then try again.";
    case 'local_not_ready':
      return `${label} can't open yet. Update Local WorkFort in Settings, then try again.`;
    default:
      return `${label} didn't open. Try again.`;
  }
}

/** Launches under way, so that a double click doesn't open two tabs. */
const opening = new Set<string>();

/**
 * Opens a hosted service in a new tab, or in the system browser from the
 * desktop and Android apps. Call it directly from the click, and never for a
 * link or a route. Says so in a toast when it fails.
 */
export async function openHosted(fort: string, s: ServiceInfo): Promise<void> {
  if (!canOpen(s)) return;
  const key = `${fort}/${s.route_id}`;
  if (opening.has(key)) return;
  opening.add(key);
  try {
    await launchService(fort, s.route_id!, s.label);
  } catch (e) {
    console.warn(`Could not open a hosted service: ${(e instanceof AppLaunchError && e.code) || 'unknown error'}`);
    addToast('error', openProblem(s.label, e), { duration: 10_000 });
  } finally {
    opening.delete(key);
  }
}

// --- Project names -----------------------------------------------------------

/** How long names are used before Hive is asked again. */
const NAMES_MAX_AGE_MS = 5 * 60_000;
const [names, setNames] = createSyncSignal<{ fort: string; byId: ReadonlyMap<string, string> }>({ fort: '', byId: new Map() });
let asked = { fort: '', at: 0 };

/** A project's display name, or its ID while the name isn't known. */
export function projectName(fort: string, id: string): string {
  return (names().fort === fort && names().byId.get(id)) || id;
}

/**
 * Reads the projects' names from Hive's team directory. Best effort: a user who
 * may not read it, or a fort without Hive, sees project IDs instead.
 */
export async function loadProjectNames(fort: string): Promise<void> {
  if (!fort || !services().some((s) => s.name === 'hive' && s.connected)) return;
  if (asked.fort === fort && Date.now() - asked.at < NAMES_MAX_AGE_MS) return;
  asked = { fort, at: Date.now() };
  try {
    const res = await fetch(`/forts/${encodeURIComponent(fort)}/api/hive/v1/directory/teams`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return;
    const directory = fromWireJson(TeamDirectorySchema, stripNulls(await res.json()));
    const byId = new Map(directory.teams.flatMap((t) => t.projects).filter((p) => p.name).map((p) => [p.id, p.name]));
    if (asked.fort === fort) setNames({ fort, byId });
  } catch {
    // The IDs stay.
  }
}

/** Forget the names (tests). */
export function resetProjectNames(): void {
  asked = { fort: '', at: 0 };
  setNames({ fort: '', byId: new Map() });
}

// --- Grouping and search -----------------------------------------------------

export interface ProjectGroup {
  id: string;
  name: string;
  services: ServiceInfo[];
}

type NameOf = (projectId: string) => string;

/** Every word of `query` is in one of `fields`. An empty query matches all. */
export function matchesWords(query: string, fields: string[]): boolean {
  const text = fields.join('\n').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** The hosted services of `list` that match `query` by name or project, ordered by project, then label. */
export function findHosted(list: ServiceInfo[], query: string, nameOf: NameOf): ServiceInfo[] {
  return list
    .filter(isHosted)
    .map((s) => ({ s, project: nameOf(s.project_id!) }))
    .filter(({ s, project }) => matchesWords(query, [s.label, s.name, project, s.project_id!]))
    .sort((a, b) =>
      a.project.localeCompare(b.project)
      || a.s.project_id!.localeCompare(b.s.project_id!)
      || a.s.label.localeCompare(b.s.label)
      || a.s.name.localeCompare(b.s.name))
    .map(({ s }) => s);
}

/** Consecutive services of one project, in the order of `sorted`. */
export function groupByProject(sorted: ServiceInfo[], nameOf: NameOf): ProjectGroup[] {
  const groups: ProjectGroup[] = [];
  for (const s of sorted) {
    const last = groups.at(-1);
    if (last?.id === s.project_id) last!.services.push(s);
    else groups.push({ id: s.project_id!, name: nameOf(s.project_id!), services: [s] });
  }
  return groups;
}
