// SPDX-License-Identifier: Apache-2.0
/** Digests as `workfort.scope.v1` microfrontend_verification.proto defines them. */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The files of a set by their relative path. */
export type FileSet = ReadonlyMap<string, Buffer>;

export const digestOf = (bytes: string | Uint8Array): string =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

export const isDigest = (s: string | undefined): boolean => s !== undefined && /^sha256:[0-9a-f]{64}$/.test(s);

export const isRelativePath = (path: string): boolean =>
  !/[\\\p{Cc}]/u.test(path) && path.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

/** The digest of a set of files. Throws for a set that has none. */
export function fileSetDigest(files: Iterable<readonly [string, string | Uint8Array]>): string {
  const list = [...files];
  if (list.length === 0) throw new Error('an empty set of files has no digest');
  if (new Set(list.map(([path]) => path)).size !== list.length) throw new Error('two files have the same path');
  for (const [path] of list) if (!isRelativePath(path)) throw new Error(`not a relative path: ${JSON.stringify(path)}`);
  list.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return digestOf(list.map(([path, content]) => `${digestOf(content).slice(7)}  ${path}\n`).join(''));
}

/** Reads every file below `dir`. Throws for a link or anything else that is no plain file. */
export function readFiles(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (below: string) => {
    for (const entry of readdirSync(join(dir, below), { withFileTypes: true })) {
      const path = below ? `${below}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.set(path, readFileSync(join(dir, path)));
      else throw new Error(`${path} in ${dir} is neither a file nor a folder`);
    }
  };
  walk('');
  return files;
}
