// SPDX-License-Identifier: Apache-2.0
/** What answers the window: the commands of `go/scope/cmd/scope-desktop/sharefiles.go`. The app refuses these from any other window. */
import { invokeHost } from '../lib/host';

/** One file, or a folder with everything in it. */
export interface SharedItem {
  id: string;
  name: string;
  folder: boolean;
  /** How many files are in it now. */
  files: number;
  bytes: number;
}

/** What the user has chosen so far. Nothing of it is shared before `saveFiles`. */
export interface SharedFiles {
  /** Goes with every command, so that none is for a tab that has taken this one's place. */
  tab: string;
  /** Empty when no agent is there yet, or the app doesn't know its name. */
  agent: string;
  /** The websites that the user approved for the tab: first the one it was shared on. */
  origins: string[];
  any: boolean;
  /** Files were shared already when the window opened. */
  sharing: boolean;
  items: SharedItem[];
}

/** The app dispatches it when the window is about something else, such as another agent. */
export const FILES_CHANGED = 'workfort:share-files';

export const shareFilesTheme = () => invokeHost<string>('share_files_theme');
/** Null when the tab isn't shared any more: the app then closes the window. */
export const getFiles = () => invokeHost<SharedFiles | null>('share_files_get');
/** Gives the page this many pixels of height. */
export const fitShareFiles = (height: number) => invokeHost<void>('share_files_fit', { height });

/** These open the system's own dialog, and answer when the user has closed it. */
export const addFiles = (tab: string) => invokeHost<SharedFiles>('share_files_add_files', { tab });
export const addFolder = (tab: string) => invokeHost<SharedFiles>('share_files_add_folder', { tab });
export const removeItem = (tab: string, item: string) => invokeHost<SharedFiles>('share_files_remove', { tab, item });

/** The app closes the window after these. */
export const saveFiles = (tab: string, any: boolean) => invokeHost<void>('share_files_save', { tab, any });
export const cancelFiles = (tab: string) => invokeHost<void>('share_files_cancel', { tab });
