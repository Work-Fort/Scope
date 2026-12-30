// SPDX-License-Identifier: Apache-2.0

/**
 * The origin of a web address: lowercase, without the default port. '' for
 * everything that can't be approved: other schemes, opaque origins, and addresses
 * with a user name or password.
 */
export function originOf(address: string | undefined): string {
  let url: URL;
  try {
    url = new URL(address ?? '');
  } catch {
    return '';
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return '';
  return url.origin;
}

/** Is this exactly an origin, as `originOf` writes it? */
export const isOrigin = (s: string): boolean => s !== '' && originOf(s) === s;
