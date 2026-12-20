// SPDX-License-Identifier: Apache-2.0
/**
 * `window.__WORKFORT_SEAL__` in a real browser: set before service UIs load,
 * age-encrypts for an X25519 key, the library loads on first call only, and
 * errors are fixed messages. With SEAL_GO=1 (`mise run test-seal-go`) a Go age
 * program also decrypts the result.
 */
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { Decrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { CHAT_PATH, ShellHarness } from './harness';

type Seal = { seal(p: { publicKey: string; content: string }): Promise<string> };

async function open(page: import('@playwright/test').Page) {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(`${CHAT_PATH}?channel=A`);
  await h.waitForShell();
}

const SECRET = 'sk-e2e-SECRET';

test('seals in the browser and the result decrypts', async ({ page }) => {
  const ageRequests: string[] = [];
  page.on('request', (r) => {
    if (/age-encryption/.test(r.url())) ageRequests.push(r.url());
  });
  await open(page);
  expect(await page.evaluate(() => typeof (window as any).__WORKFORT_SEAL__?.seal)).toBe('function');
  expect(ageRequests).toEqual([]); // not in the initial bundle

  const identity = await generateX25519Identity();
  const publicKey = await identityToRecipient(identity);
  const content = JSON.stringify({ api_key: SECRET });
  const sealed = await page.evaluate(
    ([publicKey, content]) =>
      ((window as any).__WORKFORT_SEAL__ as Seal).seal({ publicKey, content }),
    [publicKey, content],
  );
  expect(ageRequests.length).toBeGreaterThan(0); // loaded on the first call

  const d = new Decrypter();
  d.addIdentity(identity);
  expect(await d.decrypt(Buffer.from(sealed, 'base64'), 'text')).toBe(content);

  if (process.env.SEAL_GO === '1') {
    const go = spawnSync('go', ['run', '.', identity], {
      cwd: new URL('../../../src-tauri/testdata/age-decrypt', import.meta.url).pathname,
      input: sealed,
      encoding: 'utf8',
    });
    expect(go.status, go.stderr).toBe(0);
    expect(go.stdout).toBe(content);
  }
});

test('rejects a bad key and an oversized result with fixed messages', async ({ page }) => {
  await open(page);
  const publicKey = await identityToRecipient(await generateX25519Identity());
  const errors = await page.evaluate(
    async ([publicKey, secret]) => {
      const { seal } = (window as any).__WORKFORT_SEAL__ as Seal;
      const msg = (p: Promise<string>) => p.then(() => 'resolved', (e) => String(e.message));
      return [
        await msg(seal({ publicKey: 'age1nope', content: secret })),
        await msg(seal({ publicKey, content: secret + 'x'.repeat(70_000) })),
      ];
    },
    [publicKey, SECRET],
  );
  expect(errors).toEqual(['Invalid public key', 'Sealed content is too large']);
  for (const e of errors) expect(e).not.toContain(SECRET);
});
