// SPDX-License-Identifier: Apache-2.0
import type { SharedItem } from './api';

/** A size as people read it, such as `84 KB` or `1.2 MB`. */
export function sizeLabel(bytes: number): string {
  let size = bytes / 1000;
  let unit = 'KB';
  for (const next of ['MB', 'GB', 'TB']) {
    if (Math.round(size) < 1000) break;
    size /= 1000;
    unit = next;
  }
  if (unit === 'KB') return `${bytes ? Math.max(1, Math.round(size)) : 0} KB`;
  return `${size < 9.95 ? Number(size.toFixed(1)) : Math.round(size)} ${unit}`;
}

export function itemLabel(item: SharedItem): string {
  const size = sizeLabel(item.bytes);
  return item.folder ? `${item.files} ${item.files === 1 ? 'file' : 'files'}, ${size}` : size;
}

/** `a`, `a and b`, or `a, b and c`. */
export function listLabel(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
