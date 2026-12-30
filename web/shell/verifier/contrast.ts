// SPDX-License-Identifier: Apache-2.0
/** Which contrast a text needs (WCAG 2.1, 1.4.3). Below it is a warning; the probe itself finds what can't be read at all. */

/** A text of the app with the plain colour behind it, as the probe measured it. */
export interface MeasuredText {
  text: string;
  selector: string;
  contrast: number;
  /** In CSS pixels. */
  fontSize: number;
  fontWeight: string;
}

export interface LowContrast {
  text: string;
  selector: string;
  contrast: number;
  required: number;
}

/** 24 px, or 18.66 px in bold, is large. */
export function requiredContrast(fontSize: number, fontWeight: string): number {
  const bold = fontWeight === 'bold' || Number(fontWeight) >= 700;
  return fontSize >= 24 || (fontSize >= 18.66 && bold) ? 3 : 4.5;
}

/** The texts with less contrast than they need, at most `max`. Rounded down, so that none reads as if it had enough. */
export function lowContrast(texts: MeasuredText[], max = 10): LowContrast[] {
  return texts
    .map(({ text, selector, contrast, fontSize, fontWeight }) => ({ text, selector, contrast, required: requiredContrast(fontSize, fontWeight) }))
    .filter((t) => t.contrast >= 1.5 && t.contrast < t.required)
    .slice(0, max)
    .map((t) => ({ ...t, contrast: Math.floor(t.contrast * 100) / 100 }));
}
