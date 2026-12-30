// SPDX-License-Identifier: Apache-2.0
// The rules for a snapshot, used by the save API and by the launch page.
// A snapshot is a list of { path, data }: path is relative to user://, data is base64.
export const LIMITS = { files: 64, fileBytes: 256 * 1024, totalBytes: 1024 * 1024, pathLength: 200 };

export class Refused extends Error {}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isDeclared(path, declared) {
  return declared.some((d) => (d.endsWith('/') ? path.startsWith(d) : path === d));
}

function checkPath(path) {
  if (typeof path !== 'string' || !path || path.length > LIMITS.pathLength) throw new Refused('bad path');
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f:]/.test(path)) throw new Refused('bad character in path');
  if (path.split('/').some((part) => part === '' || part === '.' || part === '..')) throw new Refused('bad path');
}

/** Throws Refused unless every file is declared, well formed and within the limits. */
export function checkSnapshot(files, declared) {
  if (!Array.isArray(files)) throw new Refused('not a list of files');
  if (files.length > LIMITS.files) throw new Refused('too many files');
  const paths = new Set();
  let total = 0;
  for (const file of files) {
    if (!file || typeof file !== 'object') throw new Refused('not a file');
    checkPath(file.path);
    if (!isDeclared(file.path, declared)) throw new Refused(`not a declared save path: ${file.path}`);
    if (paths.has(file.path)) throw new Refused('same path twice');
    paths.add(file.path);
    if (typeof file.data !== 'string') throw new Refused('file without data');
    const bytes = Math.floor((file.data.length * 3) / 4);
    if (bytes > LIMITS.fileBytes + 2) throw new Refused('file too large');
    if (!BASE64.test(file.data)) throw new Refused('data is not base64');
    total += bytes;
  }
  if (total > LIMITS.totalBytes) throw new Refused('snapshot too large');
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join('/'))) throw new Refused('a file is also a folder');
    }
  }
  return files;
}
