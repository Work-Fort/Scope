/**
 * Discovery metadata a service declares about itself (`entity_prefixes` and
 * `icon` of `workfort.pylon.v1.ServiceEntry`). Pylon and Scope's backend check
 * both already; the shell doesn't rely on that.
 */

/** Distinct entity prefixes read per service; later ones are ignored. */
export const MAX_ENTITY_PREFIXES = 32;

const ENTITY_PREFIX_RE = /^[a-z][a-z0-9]{0,30}_$/;
const ICON_KEY_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** The valid prefixes in order, without duplicates. */
export function sanitizeEntityPrefixes(prefixes: readonly unknown[] | undefined): string[] {
  const valid = (prefixes ?? []).filter((p): p is string => typeof p === 'string' && ENTITY_PREFIX_RE.test(p));
  return [...new Set(valid)].slice(0, MAX_ENTITY_PREFIXES);
}

/** A symbolic icon key, or undefined for anything else (markup, a URL, nothing). */
export function sanitizeIconKey(icon: unknown): string | undefined {
  return typeof icon === 'string' && ICON_KEY_RE.test(icon) ? icon : undefined;
}

/** The entity prefix an ID starts with (`wi_` of `wi_1`), or null when it isn't an entity ID. */
export function prefixOf(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  const end = id.indexOf('_') + 1;
  const prefix = id.slice(0, end);
  return id.length > end && ENTITY_PREFIX_RE.test(prefix) ? prefix : null;
}
