/**
 * Hosted services: the long-running services of Hive projects that Pylon lists
 * next to the fort's own apps. Pylon only sends those of projects the user can
 * access, so everything here is grouping and search, never an access check.
 */
import { fromWireJson, TeamDirectorySchema } from '@workfort/proto';
import type { ServiceInfo } from './api';
import { createSyncSignal } from './sync-signal';
import { stripNulls } from './wire';
import { services } from '../stores/services';

export const isHosted = (s: Pick<ServiceInfo, 'project_id'>): boolean => Boolean(s.project_id);
/** The fort's own services, without the projects'. */
export const fortServices = (): ServiceInfo[] => services().filter((s) => !isHosted(s));
export const hostedServices = (): ServiceInfo[] => services().filter(isHosted);

/** Whether a hosted service has a page to open. */
export const canOpen = (s: ServiceInfo): boolean => s.enabled && s.ui && Boolean(s.route);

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
