/**
 * Which service UIs may run in the shell's own page. A Module Federation remote
 * runs with everything the page has: the user's session, every service's API
 * and, on desktop, the Tauri commands. So only the fort's own apps may: those
 * Pylon's listing names without a project.
 *
 * Both facts come from Scope's backend, which takes them from Pylon's
 * `GET /api/services`. Nothing a service says about itself counts.
 */
import type { ServiceInfo } from './api';

/** `project`: a Hive project hosts it. `unlisted`: Pylon's listing doesn't name it. */
export type UiRefusal = 'project' | 'unlisted';

/**
 * Why the UI of `s` may not run in this page, or null when it may. A local fort
 * may also use the services of its own configuration, which Pylon doesn't list.
 */
export function uiRefusal(s: Pick<ServiceInfo, 'project_id' | 'from_pylon'>, localFort: boolean): UiRefusal | null {
  if (s.project_id !== undefined) return 'project';
  return s.from_pylon === true || localFort ? null : 'unlisted';
}

export const REFUSAL_MESSAGES: Record<UiRefusal, string> = {
  project:
    "Project-hosted apps aren't available in WorkFort yet. They run a project's own code, so WorkFort will open them only once it can keep them separate from your account.",
  unlisted: "This app isn't in your fort's app catalog, so WorkFort can't open it.",
};
