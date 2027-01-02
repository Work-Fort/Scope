// SPDX-License-Identifier: Apache-2.0
/** The square of a picture that becomes an icon: moving and zooming it, and cutting it out. */

export interface Size { width: number; height: number }
/** The middle of the square in the picture's own pixels, and how far it is zoomed in. */
export interface Crop { x: number; y: number; zoom: number }

export const MAX_ZOOM = 4;
/** The largest icon that a fort keeps. */
const MAX_SIDE = 512;
const MIN_SIDE = 16;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/** The side of the square in the picture's pixels. At zoom 1 it is as large as fits. */
export const cropSide = (picture: Size, crop: Crop): number => Math.min(picture.width, picture.height) / crop.zoom;

/** The same square, kept inside the picture. */
export function fit(picture: Size, crop: Crop): Crop {
  const zoom = clamp(crop.zoom, 1, MAX_ZOOM);
  const half = cropSide(picture, { ...crop, zoom }) / 2;
  return { zoom, x: clamp(crop.x, half, picture.width - half), y: clamp(crop.y, half, picture.height - half) };
}

export const centered = (picture: Size): Crop => ({ x: picture.width / 2, y: picture.height / 2, zoom: 1 });

/** Moves the picture by `dx` and `dy`, as parts of the square's width. */
export function move(picture: Size, crop: Crop, dx: number, dy: number): Crop {
  const side = cropSide(picture, crop);
  return fit(picture, { ...crop, x: crop.x - dx * side, y: crop.y - dy * side });
}

/** Draws the square over the whole canvas. */
export function draw(canvas: HTMLCanvasElement, picture: ImageBitmap, crop: Crop): void {
  const context = canvas.getContext('2d');
  if (!context) return;
  const side = cropSide(picture, crop);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(picture, crop.x - side / 2, crop.y - side / 2, side, side, 0, 0, canvas.width, canvas.height);
}

/** The square as a PNG, no larger than the picture is there. */
export async function cutOut(picture: ImageBitmap, crop: Crop): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = clamp(Math.round(cropSide(picture, crop)), MIN_SIDE, MAX_SIDE);
  draw(canvas, picture, crop);
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('no picture');
  return png;
}

/** Whether the file is a PNG, JPEG or WebP, by its first bytes: names and types can be wrong. */
export async function isPicture(file: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const has = (at: number, ...want: number[]) => want.every((b, i) => bytes[at + i] === b);
  return (
    has(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ||
    has(0, 0xff, 0xd8, 0xff) ||
    (has(0, 0x52, 0x49, 0x46, 0x46) && has(8, 0x57, 0x45, 0x42, 0x50))
  );
}
