// SPDX-License-Identifier: Apache-2.0
/** Websites as the user types them. The app checks the origins again (`browserbridge.OriginOf`). */

const LOCAL = /^(localhost|[\w.-]+\.localhost|127(\.\d+){3}|\[::1\])(:\d+)?([/?#]|$)/i;

/** The origin of a typed address, or null if it isn't a website's. Without a scheme it is https, on this computer http. */
export function originOf(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${LOCAL.test(text) ? 'http' : 'https'}://${text}`;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  // A pattern such as *.example would match nothing.
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !url.hostname || url.hostname.includes('*')) return null;
  return url.origin;
}

/** An origin as its chip shows it: without https, which is the usual one. */
export const websiteLabel = (origin: string): string => origin.replace(/^https:\/\//, '');
