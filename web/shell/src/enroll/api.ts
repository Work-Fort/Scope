// SPDX-License-Identifier: Apache-2.0
/** What answers the window to enroll this computer: the commands of `go/scope/cmd/scope-desktop/thiscomputer.go`. The app refuses these from any other window. */
import { invokeHost } from '../lib/host';

/** `forts`: those of the user that have Devices, the open one first. */
export interface EnrollWindowState { theme: string; forts: { id: string; name: string }[] }

/** `checking`: the connection was lost after the Fort was told. `waitForEnrollment` has the end. */
export type EnrollResult =
  | 'enrolled' | 'managed' | 'checking' | 'needs_code' | 'bad_code' | 'no_password' | 'unreachable' | 'failed';

export const enrollWindowState = () => invokeHost<EnrollWindowState>('enroll_window_state');
/** Asks for an admin's password of this computer. `code` is '' for somebody who may enroll by themselves. */
export const enroll = (fort: string, code: string) => invokeHost<{ result: EnrollResult }>('enroll_window_enroll', { fort, code });
export const waitForEnrollment = () => invokeHost<{ result: EnrollResult }>('enroll_window_wait');
export const closeEnrollWindow = () => invokeHost<void>('enroll_window_close');
