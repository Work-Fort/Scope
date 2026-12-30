// SPDX-License-Identifier: Apache-2.0
/** Reads the pixels of a screenshot, outside every page. */
import { inflateSync } from 'node:zlib';

export interface Pixels {
  width: number;
  height: number;
  /** RGB, 3 bytes each. */
  rgb: Uint8Array;
}

/** Decodes the PNGs that Chromium writes: 8 bits, RGB or RGBA, not interlaced. */
export function decodePng(png: Buffer): Pixels {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const type = png[25];
  if (png[24] !== 8 || (type !== 2 && type !== 6) || png[28] !== 0) throw new Error('a kind of PNG that Chromium does not write');
  const parts: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const channels = type === 6 ? 4 : 3;
  const stride = width * channels;
  let line = new Uint8Array(stride);
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1);
    const filter = raw[from]!;
    const next = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? next[x - channels]! : 0;
      const up = line[x]!;
      const corner = x >= channels ? line[x - channels]! : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        add = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      next[x] = raw[from + 1 + x]! + add;
    }
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) rgb[(y * width + x) * 3 + c] = next[x * channels + c]!;
    }
    line = next;
  }
  return { width, height, rgb };
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The most common colour's luminance (0 to 1) in a part of a picture, and the share of pixels with another colour. */
export function summary(p: Pixels, r: Rect): { luminance: number; varied: number } {
  const counts = new Map<number, number>();
  const [x0, y0] = [Math.max(0, Math.floor(r.x)), Math.max(0, Math.floor(r.y))];
  const [x1, y1] = [Math.min(p.width, Math.ceil(r.x + r.width)), Math.min(p.height, Math.ceil(r.y + r.height))];
  let total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * p.width + x) * 3;
      const colour = (p.rgb[i]! << 16) | (p.rgb[i + 1]! << 8) | p.rgb[i + 2]!;
      counts.set(colour, (counts.get(colour) ?? 0) + 1);
      total++;
    }
  }
  if (total === 0) return { luminance: 0, varied: 0 };
  const [colour, count] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a));
  const luminance = (0.2126 * (colour >> 16) + 0.7152 * ((colour >> 8) & 255) + 0.0722 * (colour & 255)) / 255;
  return { luminance, varied: 1 - count / total };
}

/** A part of a picture, as far as it is inside. */
export function crop(p: Pixels, r: Rect): Pixels {
  const [x0, y0] = [Math.min(p.width, Math.max(0, Math.floor(r.x))), Math.min(p.height, Math.max(0, Math.floor(r.y)))];
  const width = Math.max(0, Math.min(p.width, Math.ceil(r.x + r.width)) - x0);
  const height = Math.max(0, Math.min(p.height, Math.ceil(r.y + r.height)) - y0);
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const from = ((y0 + y) * p.width + x0) * 3;
    rgb.set(p.rgb.subarray(from, from + width * 3), y * width * 3);
  }
  return { width, height, rgb };
}

/** How many pixels differ by more than `delta` in a channel; all of them for pictures of different sizes. */
export function changedPixels(a: Pixels, b: Pixels, delta = 16): number {
  if (a.width !== b.width || a.height !== b.height) return Math.max(a.width * a.height, b.width * b.height);
  let differ = 0;
  for (let i = 0; i < a.rgb.length; i += 3) {
    const d = Math.max(Math.abs(a.rgb[i]! - b.rgb[i]!), Math.abs(a.rgb[i + 1]! - b.rgb[i + 1]!), Math.abs(a.rgb[i + 2]! - b.rgb[i + 2]!));
    if (d > delta) differ++;
  }
  return differ;
}

/** The share of pixels that clearly differ; 1 for pictures of different sizes. */
export function difference(a: Pixels, b: Pixels): number {
  if (a.width !== b.width || a.height !== b.height) return 1;
  return changedPixels(a, b, 24) / (a.width * a.height);
}
