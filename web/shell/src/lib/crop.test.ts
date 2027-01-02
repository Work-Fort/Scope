// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, centered, cropSide, fit, isPicture, move } from './crop';

const wide = { width: 400, height: 200 };
const file = (...bytes: number[]) => new Blob([new Uint8Array([...bytes, ...new Array(16).fill(0)])]);
const text = (s: string) => new Blob([s]);

describe('cutting an icon out', () => {
  it('starts with the largest square in the middle', () => {
    expect(centered(wide)).toEqual({ x: 200, y: 100, zoom: 1 });
    expect(cropSide(wide, centered(wide))).toBe(200);
  });

  it('moves with the finger, and never past an edge', () => {
    expect(move(wide, centered(wide), 0.25, 0.5)).toEqual({ x: 150, y: 100, zoom: 1 });
    expect(move(wide, centered(wide), -9, 0)).toEqual({ x: 300, y: 100, zoom: 1 });
    // Zoomed in, the same way of the finger is less of the picture.
    expect(move(wide, { x: 200, y: 100, zoom: 2 }, 0.25, 0.25)).toEqual({ x: 175, y: 75, zoom: 2 });
  });

  it('zooms within its limits and stays inside the picture', () => {
    expect(fit(wide, { x: 200, y: 100, zoom: 99 }).zoom).toBe(MAX_ZOOM);
    expect(fit(wide, { x: 400, y: 200, zoom: 0.1 })).toEqual({ x: 300, y: 100, zoom: 1 });
  });

  it('knows pictures by what is in them', async () => {
    expect(await isPicture(file(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe(true);
    expect(await isPicture(file(0xff, 0xd8, 0xff, 0xe0))).toBe(true);
    expect(await isPicture(text('RIFF1234WEBPVP8 '))).toBe(true);
    for (const other of ['<svg xmlns="http://www.w3.org/2000/svg"/>', 'GIF89a..........', 'RIFF1234WAVEfmt ', '']) {
      expect(await isPicture(text(other)), other).toBe(false);
    }
  });
});
