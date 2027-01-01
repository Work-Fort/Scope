// SPDX-License-Identifier: Apache-2.0

import icon16 from '../public/icons/16.png';
import icon32 from '../public/icons/32.png';

/** The dot on the toolbar button. Voidable's blue-400 and green-400, as in the popup. */
const COLORS = { waiting: '#60a5fa', working: '#4ade80' };
export type Dot = keyof typeof COLORS | null;

/** Around the dot, so that it stands out from the icon. */
const RING = '#0F172A';
// In parts of the icon's size: on 32 pixels the center is at 25, 25 and the radii are 7 and 5.
const CENTER = 25 / 32;
const RING_RADIUS = 7 / 32;
const DOT_RADIUS = 5 / 32;

async function draw(icon: typeof icon16, size: number, dot: Dot): Promise<ImageData> {
  // From the bundle: the extension's own policy allows no fetch, not even of its files.
  const picture = await createImageBitmap(new Blob([icon], { type: 'image/png' }));
  const context = new OffscreenCanvas(size, size).getContext('2d')!;
  context.drawImage(picture, 0, 0, size, size);
  picture.close();
  if (dot) {
    const circle = (color: string, radius: number) => {
      context.fillStyle = color;
      context.beginPath();
      context.arc(size * CENTER, size * CENTER, size * radius, 0, 2 * Math.PI);
      context.fill();
    };
    circle(RING, RING_RADIUS);
    circle(COLORS[dot], DOT_RADIUS);
  }
  return context.getImageData(0, 0, size, size);
}

/** Both sizes that Chrome shows, as it would make the small one from the large one otherwise. */
async function drawAll(dot: Dot): Promise<Record<number, ImageData>> {
  const [small, large] = await Promise.all([draw(icon16, 16, dot), draw(icon32, 32, dot)]);
  return { 16: small, 32: large };
}

/** The icon of the toolbar button. Chrome's own badge is a box with text, so the dot is part of the picture. */
export class Toolbar {
  private wanted: Dot | undefined;
  private drawn: Promise<void> = Promise.resolve();

  show(dot: Dot): void {
    if (dot === this.wanted) return;
    this.wanted = dot;
    // One after the other, so that the last one stays.
    this.drawn = this.drawn
      .then(async () => {
        if (this.wanted === dot) await chrome.action.setIcon({ imageData: await drawAll(dot) });
      })
      .catch(() => {
        if (this.wanted === dot) this.wanted = undefined; // the next call tries again
      });
  }
}
