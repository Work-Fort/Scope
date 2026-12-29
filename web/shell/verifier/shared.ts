// SPDX-License-Identifier: Apache-2.0
/** Which copies of the shared packages a page loaded, and which versions the app asks for. */
import type { FileSet } from './digest.ts';

export interface Copy {
  version: string;
  provider: 'shell' | 'app';
  /** The scripts or style sheets that hold it. */
  from: string[];
}

export interface PackageUse {
  requested?: string;
  loaded: Copy[];
}

/** What one mounted state of the app had on its page. */
export interface PackageSample {
  state: string;
  /** Whether the app showed, and every script with an address could be read. */
  complete: boolean;
  packages: Record<string, PackageUse>;
}

/**
 * What the samples of one try say together. A second copy in any state counts, also if
 * it was gone in the next one. A copy that several states or documents show is one copy.
 * `measured` is false if a state lacks a package that the shell always loads.
 */
export function combine(samples: readonly PackageSample[], names: readonly string[]) {
  const packages: Record<string, PackageUse> = {};
  const duplicates: { name: string; state: string; loaded: Copy[] }[] = [];
  for (const name of names) {
    const copies = new Map<string, Copy>();
    let requested: string | undefined;
    for (const { state, packages: found } of samples) {
      const use = found[name];
      if (!use) continue;
      requested ??= use.requested;
      if (use.loaded.length > 1 && !duplicates.some((d) => d.name === name)) duplicates.push({ name, state, loaded: use.loaded });
      for (const c of use.loaded) {
        const key = `${c.provider} ${c.version}`;
        copies.set(key, { ...c, from: [...new Set([...(copies.get(key)?.from ?? []), ...c.from])] });
      }
    }
    if (copies.size > 0) packages[name] = { ...(requested ? { requested } : {}), loaded: [...copies.values()] };
  }
  const measured = samples.length > 0 && samples.every((s) => s.complete && names.every((n) => s.packages[n]));
  return { packages, duplicates, measured };
}

/** Versions of the shell's libraries, from its own build. */
export interface ShellBuild {
  scope_version: string;
  libraries: Record<string, string>;
}

export function readShellBuild(shell: FileSet): ShellBuild {
  const bytes = shell.get('build-info.json');
  if (!bytes || !shell.has('index.html')) throw new Error('this is no production build of the shell: build-info.json or index.html is missing');
  const info = JSON.parse(bytes.toString()) as ShellBuild;
  if (!info.scope_version || !info.libraries?.['@voidable/ui'] || !info.libraries['@voidable/theme']) {
    throw new Error("the shell's build-info.json has no versions");
  }
  return info;
}

/** A script that registers Voidable's elements holds a copy of `@voidable/ui`. */
export const definesVoidable = (source: string): boolean =>
  /customElements\s*\.\s*define\(\s*[`'"]void-[a-z]/.test(source);

/** What the app's Module Federation build says about a package: the version it holds and the range it asks for. */
export function federated(files: FileSet, name: string): { version?: string; requested?: string } {
  const quoted = name.replace(/[/]/g, '\\/');
  const record = new RegExp(
    `name:\\s*[\`'"]${quoted}[\`'"],\\s*version:\\s*[\`'"]([^\`'"]{1,64})[\`'"][\\s\\S]{0,2000}?requiredVersion:\\s*[\`'"]([^\`'"]{1,64})[\`'"]`,
  );
  for (const [path, bytes] of files) {
    const match = path.endsWith('.js') ? record.exec(bytes.toString()) : null;
    if (match) return { version: match[1], requested: match[2] };
  }
  return {};
}

/** Whether `version` is in `range`; undefined for a range that this doesn't understand. */
export function satisfies(version: string, range: string): boolean | undefined {
  if (range === '*') return true;
  const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
  const match = /^(\^|~|>=|=|)\s*v?(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
  if (!v || !match) return undefined;
  const r = match.slice(2).map(Number);
  const order = v[0]! - r[0]! || v[1]! - r[1]! || v[2]! - r[2]!;
  switch (match[1]) {
    case '>=':
      return order >= 0;
    case '~':
      return order >= 0 && v[0] === r[0] && v[1] === r[1];
    case '^': {
      // Up to the first number that isn't 0.
      const fixed = r[0]! > 0 ? 1 : r[1]! > 0 ? 2 : 3;
      return order >= 0 && r.slice(0, fixed).every((n, i) => n === v[i]);
    }
    default:
      return order === 0;
  }
}
