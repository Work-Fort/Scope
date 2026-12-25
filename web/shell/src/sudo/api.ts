// SPDX-License-Identifier: Apache-2.0
/** The commands of `src-tauri/src/sudo_approval/window.rs`. */
import { invoke } from '@tauri-apps/api/core';

export const SUDO_CHANGED_EVENT = 'workfort://sudo-approvals';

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
}

export interface SudoDetail extends SudoItem {
  cwd: string;
  executable: string;
  argv: string[];
  script: string | null;
  details: string | null;
  warning_texts: string[];
}

export interface SudoNotice {
  id: string;
  result: string;
  why: string;
}

export type SudoView = { kind: 'list' } | { kind: 'review'; id: string; from_list: boolean };

export interface SudoState {
  connected: boolean;
  view: SudoView | null;
  requests: SudoItem[];
  notices: SudoNotice[];
}

export const sudoSummary = () => invoke<SudoSummary>('sudo_approval_summary');
export const openSudoRequests = () => invoke<void>('sudo_approval_open');

// Only for the approval window: Rust refuses these from any other.
export const sudoState = () => invoke<SudoState>('sudo_approval_state');
export const sudoRequest = (id: string) => invoke<SudoDetail | null>('sudo_approval_request', { id });
export const showSudoRequest = (id: string | null) => invoke<void>('sudo_approval_show', { id });
export const answerSudoRequest = (id: string, approve: boolean) =>
  invoke<void>('sudo_approval_answer', { id, approve });
export const dismissSudoNotice = (id: string) => invoke<void>('sudo_approval_dismiss_notice', { id });
export const closeSudoWindow = () => invoke<void>('sudo_approval_close');
