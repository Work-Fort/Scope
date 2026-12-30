import { afterEach, describe, expect, it, vi } from 'vitest';
import { enterNative, leaveNative } from './native.fixture';
import { fortUnencrypted, isUnencrypted } from './unencrypted-fort';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

describe('unencrypted forts', () => {
  afterEach(leaveNative);

  it('are those on plain HTTP on another machine', () => {
    for (const address of ['http://fort.lan', 'http://192.168.1.5:16000/x', 'HTTP://Fort.example', 'http://localhost.example', 'http://[fd00::1]:80']) {
      expect(isUnencrypted(address), address).toBe(true);
    }
    for (const address of ['https://fort.lan', 'http://localhost:16000', 'http://ab12.localhost:1', 'http://127.0.0.1:16100', 'http://[::1]:1', '', 'fort.lan']) {
      expect(isUnencrypted(address), address).toBe(false);
    }
  });

  it('go by the page in a browser, and by the fort in an app', () => {
    const inside = { pylon: 'http://pylon:18000' };
    expect(fortUnencrypted(inside, 'https://fort.example/')).toBe(false);
    expect(fortUnencrypted(undefined, 'http://fort.lan/')).toBe(true);
    enterNative(async () => null);
    expect(fortUnencrypted({ pylon: 'http://fort.lan' }, 'http://127.0.0.1:1/')).toBe(true);
    expect(fortUnencrypted({ pylon: 'http://127.0.0.1:16100' }, 'http://127.0.0.1:1/')).toBe(false);
    expect(fortUnencrypted(undefined, 'http://fort.lan/')).toBe(false);
  });
});
