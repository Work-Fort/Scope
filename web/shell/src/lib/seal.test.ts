import { afterEach, describe, expect, it, vi } from 'vitest';
import { Decrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { installSeal, MAX_SEALED_BYTES, SEAL_BAD_KEY, SEAL_TOO_LARGE, seal } from './seal';

const SECRET = 'sk-test-SUPER-SECRET-value';

async function keys() {
  const identity = await generateX25519Identity();
  return { identity, publicKey: await identityToRecipient(identity) };
}

function unbase64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

describe('window.__WORKFORT_SEAL__', () => {
  afterEach(() => {
    delete window.__WORKFORT_SEAL__;
    vi.restoreAllMocks();
  });

  it('is published by installSeal', () => {
    installSeal();
    expect(window.__WORKFORT_SEAL__).toBe(seal);
  });

  it('round-trips through age', async () => {
    const { identity, publicKey } = await keys();
    const content = JSON.stringify({ api_key: SECRET, note: 'héllo ✓' });
    const sealed = await seal({ publicKey, content });
    expect(sealed).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const d = new Decrypter();
    d.addIdentity(identity);
    expect(await d.decrypt(unbase64(sealed), 'text')).toBe(content);
  });

  it('does not contain the content in the result', async () => {
    const { publicKey } = await keys();
    const sealed = await seal({ publicKey, content: SECRET });
    expect(atob(sealed)).not.toContain(SECRET);
  });

  it.each(['', 'nope', 'age1', 'age1!!!', 'AGE-SECRET-KEY-1ABC', 'age1' + 'q'.repeat(58)])(
    'rejects a bad key (%j) with a fixed message',
    async (publicKey) => {
      const err = await seal({ publicKey, content: SECRET }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(SEAL_BAD_KEY);
      expect(String(err.stack)).not.toContain(SECRET);
    },
  );

  it('rejects a result over 64 KiB without echoing the content', async () => {
    const { publicKey } = await keys();
    const content = SECRET + 'x'.repeat(MAX_SEALED_BYTES);
    const err = await seal({ publicKey, content }).catch((e) => e);
    expect(err.message).toBe(SEAL_TOO_LARGE);
    expect(err.message).not.toContain(SECRET);
  });

  it('rejects content that fits only before age overhead', async () => {
    const { publicKey } = await keys();
    const err = await seal({ publicKey, content: 'x'.repeat(MAX_SEALED_BYTES - 10) }).catch((e) => e);
    expect(err.message).toBe(SEAL_TOO_LARGE);
  });

  it('accepts a result just under the limit', async () => {
    const { publicKey } = await keys();
    const sealed = await seal({ publicKey, content: 'x'.repeat(MAX_SEALED_BYTES - 1000) });
    expect(unbase64(sealed).length).toBeLessThanOrEqual(MAX_SEALED_BYTES);
  });

  it('never logs the content', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const { publicKey } = await keys();
    await seal({ publicKey, content: SECRET });
    await seal({ publicKey: 'bad', content: SECRET }).catch(() => {});
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain(SECRET);
  });
});
