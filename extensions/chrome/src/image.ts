// SPDX-License-Identifier: Apache-2.0

export interface Picture {
  bytes: Uint8Array;
  width: number;
  height: number;
}

/** Scales a picture down until it is within all bounds. 0 is the greatest bound. */
export async function bounded(
  base64: string,
  type: 'image/png' | 'image/jpeg',
  max: { maxWidth: number; maxHeight: number; maxBytes: number },
): Promise<Picture> {
  let bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const source = await createImageBitmap(new Blob([bytes], { type }));
  try {
    const maxBytes = max.maxBytes || 32 * 1024 * 1024;
    let scale = Math.min(1, (max.maxWidth || 8192) / source.width, (max.maxHeight || 8192) / source.height);
    let { width, height } = source;
    while (scale < 1 || bytes.length > maxBytes) {
      if (scale === 1) scale = 0.8;
      width = Math.max(1, Math.floor(source.width * scale));
      height = Math.max(1, Math.floor(source.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext('2d')!.drawImage(source, 0, 0, width, height);
      bytes = new Uint8Array(await (await canvas.convertToBlob({ type, quality: 0.85 })).arrayBuffer());
      if (bytes.length <= maxBytes) break;
      if (width === 1 && height === 1) throw new Error('no picture is that small');
      scale *= 0.8;
    }
    return { bytes, width, height };
  } finally {
    source.close();
  }
}
