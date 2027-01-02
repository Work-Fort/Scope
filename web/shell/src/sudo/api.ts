// SPDX-License-Identifier: Apache-2.0
/**
 * What answers the approval window: on Linux the commands of
 * `go/scope/internal/sudoapproval`, on Android `SudoApprovalBridge.kt`,
 * which knows the same commands by the same names.
 */
import { invokeHost } from '../lib/host';
import { listenHost } from '../lib/mobile';

/** A new request is here, and its toast waits for the sound. Only on the desktop: Android's has its own. */
export const SUDO_CHIME_EVENT = 'workfort://sudo-chime';
export const SUDO_CHANGED_EVENT = 'workfort://sudo-approvals';
/** The same on Android, as an event of the page. */
export const ANDROID_SUDO_CHANGED_EVENT = 'workfort:sudo-approvals';

declare global {
  interface Window {
    /** Only in the approval window on Android, never where services' interfaces run. */
    WorkFortSudo?: {
      /** Answers with JSON: `{"ok": …}` or `{"error": "…"}`. */
      call(command: string, args: string): string;
    };
  }
}

async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const android = window.WorkFortSudo;
  if (!android) return invokeHost<T>(command, args);
  const answer = JSON.parse(android.call(command, JSON.stringify(args))) as { ok?: T; error?: string };
  if (answer.error !== undefined) throw answer.error;
  return (answer.ok ?? null) as T;
}

/** Calls `changed` whenever the requests did. Resolves to a function that ends it. */
export async function onSudoChanged(changed: () => void): Promise<() => void> {
  if (!window.WorkFortSudo) return listenHost(SUDO_CHANGED_EVENT, changed);
  window.addEventListener(ANDROID_SUDO_CHANGED_EVENT, changed);
  return () => window.removeEventListener(ANDROID_SUDO_CHANGED_EVENT, changed);
}

export interface SudoSummary {
  open: number;
  notices: number;
}

export interface SudoItem {
  id: string;
  requester: string;
  host: string;
  command: string;
  is_script: boolean;
  warnings: number;
  /** Milliseconds since 1970. */
  created_at: number | null;
  /** `null`: it doesn't expire. */
  expires_at: number | null;
  /** Answered here, not yet confirmed. */
  answering: boolean;
  /** Why the last answer given here didn't get through. */
  failed?: string | null;
  /** Set for a request of another machine, which came through Flow. */
  remote?: { machine_id: string; flow_refusal: string | null } | null;
}

/** The public half of the key with which this device signs answers. */
export interface SudoDevice {
  /** Its fingerprint: lowercase hex SHA-256 of the key in DER. */
  key_id: string;
  algorithm: string;
  /** SPKI in DER, Base64. */
  public_key: string;
  /** `false`: the phone keeps the key in software only. */
  hardware?: boolean;
}

/** A request in Flow that can't be shown, so can't be answered. */
export interface SudoBroken {
  id: string;
  why: string;
}

export interface SudoDetail extends SudoItem {
  cwd: string;
  executable: string;
  argv: string[];
  script: string | null;
  details: string | null;
  warning_texts: string[];
}

/** A request of this computer that the user approved. Only on the desktop. */
export interface SudoRun {
  id: string;
  requester: string;
  host: string;
  command: string;
  is_script: boolean;
  state: 'running' | 'completed' | 'not_run';
  /** Milliseconds since 1970, as the next two. */
  approved_at: number;
  /** `null`: it is still being checked, or never started. */
  started_at: number | null;
  ended_at: number | null;
  /** `null` if it isn't known, or there is none. */
  exit_code: number | null;
  /** Stopped because its time was up. */
  timed_out: boolean;
  /** Why it didn't run, or why there is no exit code. */
  reason: string | null;
  /** The agent was given the result. */
  result_read: boolean;
}

export type SudoStream = 'stdout' | 'stderr';

/** A part of a run's output. */
export interface SudoOutputPart {
  /** Bytes that there are so far. */
  size: number;
  /** Base64. Empty at the end. */
  data: string | null;
}

export interface SudoNotice {
  id: string;
  result: string;
  why: string;
}

export type SudoView = { kind: 'list' } | { kind: 'review'; id: string; from_list: boolean } | { kind: 'device' } | { kind: 'jobs' };

/** The item of another machine's fixed job in Flow, with its fields as they are there; `jobs.ts` reads them. */
export interface SudoJobItem {
  item: string;
  fields: Partial<Record<string, string>>;
}

export interface SudoJobs {
  /** Read at least once. */
  loaded: boolean;
  items: SudoJobItem[];
  /** Why the last look at Flow failed. */
  failed: string | null;
  /** Items for which an Off is on its way to Flow. */
  sending: string[];
  /** Why an Off given here didn't get there, by item. */
  not_sent: Partial<Record<string, string>>;
}

/** What an Off is signed for: exactly the job that was shown. */
export interface SudoJobOff {
  item: string;
  machine_id: string;
  job_name: string;
  nonce: string;
}

export interface SudoState {
  /** The fort that requests from other computers come from. */
  fort?: string;
  connected: boolean;
  view: SudoView | null;
  requests: SudoItem[];
  /** Those that still run first, then the latest. */
  runs?: SudoRun[];
  notices: SudoNotice[];
  broken?: SudoBroken[];
  device?: SudoDevice | null;
  /** Only while the window shows the jobs. */
  jobs?: SudoJobs | null;
}

export const sudoSummary = () => invoke<SudoSummary>('sudo_approval_summary');
export const openSudoRequests = () => invoke<void>('sudo_approval_open');

/** Whether this computer has a key to sign with. */
export const canSignSudo = () => invoke<boolean>('sudo_approval_can_sign');
export const openSudoDevice = () => invoke<void>('sudo_approval_open_device');
export const openSudoJobs = () => invoke<void>('sudo_approval_open_jobs');

/** Answers {@link SUDO_CHIME_EVENT}. `handled`: the toast stays silent. */
export const sudoChimed = (id: number, handled: boolean) => invoke<void>('sudo_approval_chimed', { id, handled });

// Only for the approval window: the app refuses these from any other.
export const sudoState = () => invoke<SudoState>('sudo_approval_state');
export const sudoRequest = (id: string) => invoke<SudoDetail | null>('sudo_approval_request', { id });
export const showSudoRequest = (id: string | null) => invoke<void>('sudo_approval_show', { id });
export const answerSudoRequest = (id: string, approve: boolean) =>
  invoke<void>('sudo_approval_answer', { id, approve });
export const sudoOutput = (id: string, stream: SudoStream, offset: number) =>
  invoke<SudoOutputPart>('sudo_approval_output', { id, stream, offset });
export const dismissSudoNotice = (id: string) => invoke<void>('sudo_approval_dismiss_notice', { id });
export const showSudoDevice = () => invoke<void>('sudo_approval_show_device');
export const showSudoJobs = () => invoke<void>('sudo_approval_show_jobs');
/** Reads the jobs again; what was found comes with the state. */
export const loadSudoJobs = () => invoke<void>('sudo_approval_load_jobs');
export const switchSudoJobOff = (job: SudoJobOff) => invoke<void>('sudo_approval_job_off', { job });
export const closeSudoWindow = () => invoke<void>('sudo_approval_close');
