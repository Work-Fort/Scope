import { createSyncSignal } from '../lib/sync-signal';
import {
  LOCAL_UPDATE_PROGRESS_EVENT,
  applyLocalStackUpdates,
  getLocalStackUpdates,
  isDesktopApp,
  listenHost,
  type LocalStackComponent,
  type LocalStackProgress,
  type LocalStackUpdates,
  type LocalStackWorker,
} from '../lib/mobile';
import { addBanner, banners, removeBanner } from './banners';
import { requestOpenSettings } from './settings-request';
import { addToast } from './toasts';
import { shellStorage } from '../lib/shell-storage';

/**
 * Local WorkFort stack & runtime updates (#scope#1356): what the app's
 * `get_local_stack_updates` reports, the floating "updates are ready" card,
 * and the 1-click "Update containers" run with its per-step progress.
 * Desktop only; `updates` stays `null` in the browser and on Android.
 */

/** The steps of an update run, in order, with what the user sees. */
export const UPDATE_STEPS = [
  { step: 'check', label: 'Check versions' },
  { step: 'workers', label: 'Agent workers' },
  { step: 'pull', label: 'Download images' },
  { step: 'tools', label: 'Update agent tools' },
  { step: 'recreate', label: 'Recreate containers' },
  { step: 'health', label: 'Health checks' },
  { step: 'agents', label: 'Restart agents' },
  { step: 'prune', label: 'Remove old images' },
] as const;

export interface StepState {
  status: LocalStackProgress['status'];
  message: string;
}

export interface LocalStackState {
  updates: LocalStackUpdates | null;
  checking: boolean;
  applying: boolean;
  /** Progress of the current or last run, by step. */
  steps: Record<string, StepState>;
  /** Agent workers that are running; set when a run waits for confirmation. */
  confirm: LocalStackWorker[] | null;
  error: string | null;
  /** The last run finished (`updated`) with these warnings. */
  warnings: string[];
  finished: boolean;
}

const EMPTY: LocalStackState = {
  updates: null,
  checking: false,
  applying: false,
  steps: {},
  confirm: null,
  error: null,
  warnings: [],
  finished: false,
};

const [localStack, setLocalStack] = createSyncSignal<LocalStackState>(EMPTY);
export { localStack };

function patch(p: Partial<LocalStackState>): void {
  setLocalStack({ ...localStack(), ...p });
}

const BANNER_PREFIX = 'local-stack-update:';
const DISMISSED_KEY = 'wf-local-stack-update-dismissed';
/** Startup check delay: never slow down the shell's first paint. */
export const STARTUP_CHECK_DELAY_MS = 8000;

export const bannerKey = (fingerprint: string) => `${BANNER_PREFIX}${fingerprint}`;

function dismissedFingerprint(): string | null {
  try {
    return shellStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

function rememberDismissed(fingerprint: string): void {
  try {
    shellStorage.setItem(DISMISSED_KEY, fingerprint);
  } catch {
    // Restricted webviews: the card comes back next launch.
  }
}

export function pendingComponents(u: LocalStackUpdates | null): LocalStackComponent[] {
  return u?.components.filter((c) => c.pending) ?? [];
}

/** `v0.41.0`, else a short digest (`sha256:2c51bad7`), else `Not available`. */
export function versionText(v: { version: string | null; digest: string | null } | null | undefined): string {
  if (!v) return 'Not available';
  if (v.version) return v.version;
  if (v.digest) return v.digest.slice(0, 15);
  return 'Not available';
}

/** `Hive v0.41.0 → v0.42.0` */
export function changeText(c: LocalStackComponent): string {
  const from = versionText(c.current);
  const to = versionText(c.target);
  if (c.kind === 'tools') return `${c.label}: refresh to the latest versions`;
  if (!c.current) return `${c.label} ${to}`;
  if (from === to) return `${c.label} ${to} (new build)`;
  return `${c.label} ${from} → ${to}`;
}

/** Why a component is pending, in words. */
export function reasonText(c: LocalStackComponent): string {
  switch (c.reason) {
    case 'new_version':
      return 'New version';
    case 'new_image':
      return 'New build';
    case 'settings_changed':
      return 'New settings';
    case 'missing':
      return 'Container missing';
    case 'not_downloaded':
      return 'Not downloaded';
    case 'new_updater':
      return 'New tool updater';
    case 'last_update_failed':
      return 'Last update failed';
    default:
      return c.pending ? 'Update available' : 'Up to date';
  }
}

/** The card's text: how many components and which. */
export function bannerDetails(u: LocalStackUpdates): string {
  const pending = pendingComponents(u);
  const names = pending.slice(0, 3).map(changeText);
  const more = pending.length > 3 ? `, and ${pending.length - 3} more` : '';
  return `${names.join(', ')}${more}.`;
}

/** Shows the floating card for an undismissed pending set, else removes it. */
function syncBanner(u: LocalStackUpdates | null, applying: boolean): void {
  const fingerprint = u?.pending && !applying ? u.fingerprint : null;
  const show = Boolean(fingerprint && dismissedFingerprint() !== fingerprint);
  const keep = show && fingerprint ? bannerKey(fingerprint) : undefined;
  for (const b of banners()) {
    if (b.key.startsWith(BANNER_PREFIX) && b.key !== keep) removeBanner(b.key);
  }
  if (!show || !u || !fingerprint) return;
  const count = pendingComponents(u).length;
  addBanner(
    bannerKey(fingerprint),
    'info',
    count === 1 ? 'A Local WorkFort update is ready' : `${count} Local WorkFort updates are ready`,
    bannerDetails(u),
    'system',
    {
      label: 'Update containers',
      onAction: () => {
        requestOpenSettings('local');
        void applyUpdates();
      },
    },
    () => rememberDismissed(fingerprint),
  );
}

/** Applies a report from the app. */
export function applyUpdatesState(u: LocalStackUpdates | null): void {
  patch({ updates: u });
  // No card while a run is going or its question is open.
  syncBanner(u, localStack().applying || localStack().confirm !== null);
}

/** Re-reads the pending updates. Failures (engine stopped) stay quiet. */
export async function refresh(): Promise<void> {
  if (!isDesktopApp()) return;
  patch({ checking: true });
  try {
    const u = await getLocalStackUpdates();
    patch({ checking: false });
    applyUpdatesState(u);
  } catch (e) {
    patch({ checking: false, error: errorText(e) });
  }
}

function errorText(e: unknown): string {
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message;
  return 'Unknown error';
}

/** Records one `local://update-progress` event. */
export function recordProgress(p: LocalStackProgress): void {
  if (p.step === 'done') return;
  patch({ steps: { ...localStack().steps, [p.step]: { status: p.status, message: p.message } } });
}

/**
 * "Update containers". With running agent workers the first call stops at
 * `confirm`; `allowActiveWorkers` (the "Update anyway" button) goes ahead.
 */
export async function applyUpdates(allowActiveWorkers = false): Promise<void> {
  if (!isDesktopApp() || localStack().applying) return;
  patch({ applying: true, steps: {}, confirm: null, error: null, warnings: [], finished: false });
  syncBanner(localStack().updates, true);
  try {
    const out = await applyLocalStackUpdates(allowActiveWorkers);
    if (!out) {
      patch({ applying: false });
      return;
    }
    if (out.status === 'needs_confirmation') {
      patch({ applying: false, confirm: out.updates.active_workers });
      applyUpdatesState(out.updates);
      return;
    }
    patch({ applying: false, warnings: out.warnings, finished: out.status === 'updated' });
    applyUpdatesState(out.updates);
    if (out.status === 'updated') {
      addToast(out.warnings.length ? 'warning' : 'success', out.warnings.length
        ? `Local WorkFort updated with ${out.warnings.length} warning(s)`
        : 'Local WorkFort is up to date');
    }
  } catch (e) {
    patch({ applying: false, error: errorText(e) });
    syncBanner(localStack().updates, false);
    addToast('error', 'The Local WorkFort update failed');
  }
}

/** "Wait": closes the active-worker question without updating. */
export function cancelConfirm(): void {
  patch({ confirm: null, steps: {} });
  syncBanner(localStack().updates, false);
}

/**
 * Desktop only: checks shortly after start and follows update progress.
 * The app answers without touching any engine when Local WorkFort isn't set up.
 */
export function startLocalStackUpdates(delayMs = STARTUP_CHECK_DELAY_MS): () => void {
  if (!isDesktopApp()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  const timer = setTimeout(() => void refresh(), delayMs);
  void listenHost<LocalStackProgress>(LOCAL_UPDATE_PROGRESS_EVENT, recordProgress).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    clearTimeout(timer);
    unlisten?.();
  };
}

/** Tests: back to the initial state. */
export function resetLocalStack(): void {
  setLocalStack(EMPTY);
}
