/**
 * `window.__WORKFORT_SEAL__`: encrypts text to an age X25519 key, so a service
 * page (Hive) can send a secret the user typed to a keeper without the
 * service's server ever seeing it. See docs/frontend/seal.md.
 *
 * The helper never looks inside `content`, never logs it and never puts it in
 * an error. The age library loads on the first call only.
 */
export interface WorkFortSealParams {
  /** The request's X25519 recipient, `age1...`. */
  publicKey: string;
  /** The text to encrypt (JSON in practice; the helper does not parse it). */
  content: string;
}

export type WorkFortSeal = (params: WorkFortSealParams) => Promise<string>;

/** Largest age file the helper returns, in bytes. */
export const MAX_SEALED_BYTES = 64 * 1024;

export const SEAL_BAD_KEY = 'Invalid public key';
export const SEAL_TOO_LARGE = 'Sealed content is too large';
export const SEAL_FAILED = 'Could not seal the content';

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export async function seal(params: WorkFortSealParams): Promise<string> {
  const publicKey = params?.publicKey;
  const content = params?.content;
  if (typeof publicKey !== 'string' || !/^age1[a-z0-9]+$/.test(publicKey)) {
    throw new Error(SEAL_BAD_KEY);
  }
  if (typeof content !== 'string') throw new Error(SEAL_FAILED);
  // Cheap bound before encrypting: age adds well under 1 KiB of overhead.
  if (content.length > MAX_SEALED_BYTES) throw new Error(SEAL_TOO_LARGE);

  let out: Uint8Array;
  try {
    const { Encrypter } = await import('age-encryption');
    const e = new Encrypter();
    e.addRecipient(publicKey);
    out = await e.encrypt(content);
  } catch {
    // Library errors may echo input; report a fixed message instead.
    throw new Error(SEAL_BAD_KEY);
  }
  if (out.length > MAX_SEALED_BYTES) throw new Error(SEAL_TOO_LARGE);
  return toBase64(out);
}

/** Publishes `window.__WORKFORT_SEAL__` (browser, desktop app and Android). */
export function installSeal(): void {
  if (typeof window === 'undefined') return;
  window.__WORKFORT_SEAL__ = seal;
}
