// SPDX-License-Identifier: Apache-2.0

import icon from '../public/icons/32.png';

/** The dot on the toolbar button. Voidable's blue-400 and green-400, as in the popup. */
const COLORS = { waiting: '#60a5fa', working: '#4ade80' };
export type Dot = keyof typeof COLORS | null;

const SIZE = 32;
const RADIUS = 5.5;

async function draw(dot: Dot): Promise<ImageData> {
  // From the bundle: the extension's own policy allows no fetch, not even of its files.
  const picture = await createImageBitmap(new Blob([icon], { type: 'image/png' }));
  const context = new OffscreenCanvas(SIZE, SIZE).getContext('2d')!;
  context.drawImage(picture, 0, 0, SIZE, SIZE);
  picture.close();
  if (dot) {
    context.fillStyle = COLORS[dot];
    context.beginPath();
    context.arc(SIZE - RADIUS, SIZE - RADIUS, RADIUS, 0, 2 * Math.PI);
    context.fill();
  }
  return context.getImageData(0, 0, SIZE, SIZE);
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
        if (this.wanted === dot) await chrome.action.setIcon({ imageData: { [SIZE]: await draw(dot) } });
      })
      .catch(() => {
        if (this.wanted === dot) this.wanted = undefined; // the next call tries again
      });
  }
}
