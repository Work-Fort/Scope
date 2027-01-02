// SPDX-License-Identifier: Apache-2.0
/**
 * What answers the window for shells: the commands of `go/scope/cmd/scope-desktop/shellwindow.go`. The app
 * refuses these from any other window.
 */
import type { Grantee } from '../lib/device-grants';
import { invokeHost } from '../lib/host';
import { HIVE } from '../lib/lending';
import type { ShellAccount, ShellState } from '../lib/mobile';

/** A shell that is on, or goes on with "Save". */
export interface SharedShell { local_id: string; label: string; recipients: Grantee[] }
interface About {
  theme: string;
  fort_name: string;
  /** Shells, or this one, are off. */
  turn_on: boolean;
}
export type AccountState = About & { task: 'account'; shells: ShellState; shared: SharedShell[] };
export type AccessState = About & { task: 'access'; shell: { local_id: string; label: string } };
export type ShellWindowState = AccountState | AccessState;

/** Go leaves out a list without anything in it. */
const whole = <T extends ShellWindowState>(s: T): T => (s.task === 'account' ? { ...s, shared: s.shared ?? [] } : s);

export const shellWindowState = () => invokeHost<ShellWindowState>('shell_window_state').then(whole);
/** Looks again at what the user can choose from. */
export const checkAccounts = () => invokeHost<AccountState>('shell_window_check').then(whole);
/** Turns shells on, with the fort that the window names, and closes the window. */
export const saveAccount = (account: ShellAccount) => invokeHost<void>('shell_window_save', { account });
/** While the shell is off: who gets it back when it goes on. */
export const allowedRecipients = () => invokeHost<Grantee[]>('shell_window_allowed');
/** Turns the shell on, for these and for those who were allowed already. */
export const addRecipients = (recipients: Grantee[]) => invokeHost<Grantee[]>('shell_window_add', { recipients });
export const removeRecipients = (recipients: Grantee[]) => invokeHost<Grantee[]>('shell_window_remove', { recipients });
export const closeShellWindow = () => invokeHost<void>('shell_window_close');

/** The names of the fort's agents and teams. The window can ask the fort nothing else. */
export async function askNames(url: string): Promise<Response> {
  const { pathname, searchParams } = new URL(url, 'http://localhost');
  const answer = (a: { status: number; body: string }) => new Response(a.body, { status: a.status });
  if (pathname === `${HIVE}/agents`) return answer(await invokeHost('shell_window_agents', { team: searchParams.get('team_id') ?? '' }));
  if (pathname === `${HIVE}/directory/teams`) return answer(await invokeHost('shell_window_teams'));
  throw new Error('not in this window');
}
