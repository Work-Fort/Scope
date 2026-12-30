// SPDX-License-Identifier: Apache-2.0
/**
 * Forts on plain HTTP. They work like any other; the shell only says that nothing
 * encrypts the connection. A fort on this device needs no such note.
 */
import type { FortInfo } from './api';
import { isNativeApp } from './host';

export const UNENCRYPTED_TITLE = 'Unencrypted connection';
export const UNENCRYPTED_TEXT = 'This Fort is connected over HTTP without encryption.';

/** Whether `address` is plain HTTP to another machine. */
export function isUnencrypted(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  const local = /^(?:(?:.+\.)?localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname);
  return url.protocol === 'http:' && !local;
}

/**
 * Whether the user reaches the fort that way. An app connects to the fort's own address.
 * A browser connects to this page's: the one in the fort list is `scope-server`'s way to
 * the fort, often a container network.
 */
export function fortUnencrypted(fort: Pick<FortInfo, 'pylon'> | undefined, page = window.location.href): boolean {
  return isUnencrypted(isNativeApp() ? (fort?.pylon ?? '') : page);
}
