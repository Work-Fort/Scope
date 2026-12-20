import { afterEach, describe, expect, it, vi } from 'vitest';
import { Decrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { installSeal, MAX_SEALED_BYTES, SEAL_BAD_KEY, SEAL_FAILED, SEAL_TOO_LARGE, seal } from './seal';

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
    expect(typeof window.__WORKFORT_SEAL__?.seal).toBe('function');
    expect(window.__WORKFORT_SEAL__?.seal).toBe(seal);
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

  it.each(['', 'nope', 'age1', 'age1!!!', 'AGE-SECRET-KEY-1ABC', 'age1' + 'q'.repeat(58), 'age1pq1' + 'q'.repeat(55), 'age1pq1' + 'q'.repeat(1900)])(
    'rejects a bad key (%j) with a fixed message',
    async (publicKey) => {
      const err = await seal({ publicKey, content: SECRET }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(SEAL_BAD_KEY);
      expect(String(err.stack)).not.toContain(SECRET);
    },
  );

  it('rejects content whose base64 result is over 64 KiB, without echoing it', async () => {
    const { publicKey } = await keys();
    const content = SECRET + 'x'.repeat(MAX_SEALED_BYTES);
    const err = await seal({ publicKey, content }).catch((e) => e);
    expect(err.message).toBe(SEAL_TOO_LARGE);
    expect(err.message).not.toContain(SECRET);
  });

  it('limits the base64 string, just under and just over', async () => {
    const { publicKey } = await keys();
    // Find the largest content length whose sealed base64 fits, by probing.
    const lenFor = async (n: number) => (await seal({ publicKey, content: 'x'.repeat(n) })).length;
    // age overhead is constant for one recipient; derive it from a small sample.
    const overhead = (await lenFor(300)) - Math.ceil((300 + 0) / 3) * 4;
    let n = Math.floor(((MAX_SEALED_BYTES - overhead) / 4) * 3) - 40;
    while ((await lenFor(n + 1).catch(() => Infinity)) <= MAX_SEALED_BYTES) n++;
    const under = await seal({ publicKey, content: 'x'.repeat(n) });
    expect(under.length).toBeLessThanOrEqual(MAX_SEALED_BYTES);
    expect(under.length).toBeGreaterThan(MAX_SEALED_BYTES - 8);
    const err = await seal({ publicKey, content: 'x'.repeat(n + 1) }).catch((e) => e);
    expect(err.message).toBe(SEAL_TOO_LARGE);
  });

  it('gives a fixed message when the library fails to load, and recovers', async () => {
    const { publicKey } = await keys();
    vi.resetModules();
    vi.doMock('age-encryption', () => {
      throw new Error(`chunk failed ${SECRET}`);
    });
    const failing = await import('./seal');
    const err = await failing.seal({ publicKey, content: SECRET }).catch((e) => e);
    expect(err.message).toBe(SEAL_FAILED);
    expect(err.message).not.toContain(SECRET);
    vi.doUnmock('age-encryption');
    vi.resetModules();
    const ok = await import('./seal');
    expect(await ok.seal({ publicKey, content: SECRET })).toMatch(/^[A-Za-z0-9+/]+=*$/);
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
