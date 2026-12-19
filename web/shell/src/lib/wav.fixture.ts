/** Test fixture: builds RIFF/WAVE files for the notification sound tests. */
/** A RIFF/WAVE file; `dataBytes` of silence unless `samples` are given. */
export function makeWav(opts: {
  sampleRate?: number;
  channels?: number;
  bits?: number;
  format?: number;
  dataBytes?: number;
  samples?: number[];
  oddChunk?: boolean;
} = {}): ArrayBuffer {
  const { sampleRate = 8000, channels = 1, bits = 16, format = 1, oddChunk = false } = opts;
  const dataBytes = opts.samples ? opts.samples.length * 2 : (opts.dataBytes ?? 1600);
  const blockAlign = (channels * bits) / 8;
  const extra = oddChunk ? 12 : 0;
  const total = 44 + extra + dataBytes;
  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, total - 8, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, format, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bits, true);
  let o = 36;
  if (oddChunk) {
    str(o, 'LIST');
    v.setUint32(o + 4, 3, true);
    o += 12;
  }
  str(o, 'data');
  v.setUint32(o + 4, dataBytes, true);
  opts.samples?.forEach((s, i) => v.setInt16(o + 8 + i * 2, s, true));
  return buf;
}
