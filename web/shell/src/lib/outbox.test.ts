// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript-6'; // TypeScript 7 has no JavaScript API
import { enterNative, leaveNative } from './native.fixture';
import { endOutboxes, installOutboxBridge, outboxWaiting } from './outbox';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

describe('the outbox bridge in the apps', () => {
  let calls: Array<[string, any]>;
  let answers: Record<string, unknown>;

  beforeEach(() => {
    calls = [];
    answers = { outbox_open: { status: 'ok', epoch: 3 } };
    window.history.replaceState(null, '', '/forts/home/chat');
    enterNative((command, args) => {
      calls.push([command, args]);
      return answers[command] ?? { status: 'ok', epoch: 3 };
    });
    installOutboxBridge();
  });
  afterEach(() => {
    endOutboxes('home');
    leaveNative();
    delete window.__WORKFORT_OUTBOX__;
  });
  const open = () => window.__WORKFORT_OUTBOX__!.open('sharkfin');

  it('names the fort, the service and the epoch, and no user', async () => {
    const box = await open();
    await box.put('m-1', { text: 'hi' });
    await box.remove('m-1');
    const own = { fort: 'home', service: 'sharkfin' };
    expect(calls).toEqual([
      ['outbox_open', own],
      ['outbox_put', { ...own, epoch: 3, id: 'm-1', payload: { text: 'hi' } }],
      ['outbox_remove', { ...own, epoch: 3, id: 'm-1' }],
    ]);
    expect(await box.items()).toEqual([]);
  });

  it.each(['full', 'too_large', 'conflict', 'signed_out', 'stale'])('rejects with the code %s', async (status) => {
    const box = await open();
    answers.outbox_put = { status };
    await expect(box.put('m-1', 1)).rejects.toMatchObject({ name: 'OutboxError', code: status });
    expect(box.signal.aborted).toBe(status === 'stale');
  });

  it('refuses what is no service name or no JSON', async () => {
    for (const name of ['', 'Chat', 'a_b', '1a', 'a'.repeat(64)]) await expect(window.__WORKFORT_OUTBOX__!.open(name)).rejects.toThrow(TypeError);
    const box = await open();
    await expect(box.put('m-1', undefined)).rejects.toThrow(TypeError);
  });

  it('ends open outboxes and what they are sending when the items are deleted', async () => {
    const box = await open();
    const other = await window.__WORKFORT_OUTBOX__!.open('flow');
    let stored!: (v: unknown) => void;
    answers.outbox_put = new Promise((resolve) => (stored = resolve));
    const late = box.put('m-1', 1);
    endOutboxes('home');
    stored({ status: 'ok', epoch: 3 });
    await expect(late).rejects.toMatchObject({ code: 'stale' });
    expect(box.signal.aborted && other.signal.aborted).toBe(true);
    await expect(box.items()).rejects.toMatchObject({ code: 'stale' });
    expect((await open()).signal.aborted).toBe(false);
  });

  it('is stale when the app has a newer epoch', async () => {
    const box = await open();
    answers.outbox_open = { status: 'ok', epoch: 4, items: [{ id: 'x', payload: 1, created_at: '' }] };
    await expect(box.items()).rejects.toMatchObject({ code: 'stale' });
    expect(box.signal.aborted).toBe(true);
  });
});

// In a browser an app's UI sees no outbox, and keeps unsent items in memory.
describe('TestWebOutboxOfflineNotice', () => {
  it('has no outbox in a browser, and stores nothing there', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    installOutboxBridge();
    expect('__WORKFORT_OUTBOX__' in window).toBe(false);
    expect(await outboxWaiting('home')).toBe(0);
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
  });

  it('has none in an app that can not keep one', () => {
    enterNative(() => null, { capabilities: ['oidc_logout'] });
    installOutboxBridge();
    leaveNative();
    expect('__WORKFORT_OUTBOX__' in window).toBe(false);
  });

  it.each(['src/lib/outbox.ts', 'src/stores/unsent.ts', 'src/components/unsent-dialog.tsx'])('%s uses no browser storage', (file) => {
    const source = ts.sys.readFile(file)!;
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|\bcaches\b|shellStorage|__WORKFORT_PREFERENCES__/);
  });
});
