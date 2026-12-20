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

export interface WorkFortSeal {
  seal(params: WorkFortSealParams): Promise<string>;
}

/** Longest result the helper returns: the base64 string, in characters. */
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

const X25519_KEY = /^age1[a-z0-9]{58}$/;

export async function seal(params: WorkFortSealParams): Promise<string> {
  const publicKey = params?.publicKey;
  const content = params?.content;
  // X25519 only: post-quantum `age1pq1...` keys are refused.
  if (typeof publicKey !== 'string' || !X25519_KEY.test(publicKey) || publicKey.startsWith('age1pq1')) {
    throw new Error(SEAL_BAD_KEY);
  }
  if (typeof content !== 'string') throw new Error(SEAL_FAILED);
  // Cheap bound before encrypting: the age file is larger than the content,
  // so its base64 is at least this long.
  const bytes = new TextEncoder().encode(content).length;
  if (Math.ceil(bytes / 3) * 4 > MAX_SEALED_BYTES) throw new Error(SEAL_TOO_LARGE);

  let Encrypter: typeof import('age-encryption').Encrypter;
  try {
    ({ Encrypter } = await import('age-encryption'));
  } catch {
    throw new Error(SEAL_FAILED);
  }
  let e: InstanceType<typeof Encrypter>;
  try {
    e = new Encrypter();
    e.addRecipient(publicKey);
  } catch {
    // Library errors may echo input; report a fixed message instead.
    throw new Error(SEAL_BAD_KEY);
  }
  let out: Uint8Array;
  try {
    out = await e.encrypt(content);
  } catch {
    throw new Error(SEAL_FAILED);
  }
  const sealed = toBase64(out);
  if (sealed.length > MAX_SEALED_BYTES) throw new Error(SEAL_TOO_LARGE);
  return sealed;
}

/** Publishes `window.__WORKFORT_SEAL__` (browser, desktop app and Android). */
export function installSeal(): void {
  if (typeof window === 'undefined') return;
  window.__WORKFORT_SEAL__ = { seal };
}
