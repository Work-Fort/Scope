// SPDX-License-Identifier: Apache-2.0

/**
 * The version for the manifest: the release's (`v1.2.3` or `1.2.3`), or without one the
 * package's. Throws unless Chrome takes it: one to four integers up to 65535, without
 * leading zeros and not all zero.
 */
export function extensionVersion(release, own) {
  const version = release ? release.replace(/^v/, '') : own;
  const parts = version.split('.');
  const valid =
    parts.length <= 4 &&
    parts.every((part) => /^(0|[1-9]\d{0,4})$/.test(part) && Number(part) <= 65535) &&
    parts.some((part) => part !== '0');
  if (!valid) throw new Error(`Chrome takes no extension version '${version}' (SCOPE_VERSION); use one like v1.2.3.`);
  return version;
}
