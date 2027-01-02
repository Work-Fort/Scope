// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import UnsentDialog from './unsent-dialog';
import { removeFort, resetFortsForTests } from '../lib/forts';
import { NATIVE_SIGN_IN_EVENT, completeOidcCallback, installHeldSignIn, oidcLogout } from '../lib/mobile';
import { enterNative, leaveNative } from '../lib/native.fixture';
import { answerUnsent } from '../stores/unsent';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  flush();
};

describe('messages that wait to be sent', () => {
  let dispose: () => void;
  let calls: Array<[string, unknown]>;
  /** The app's answers to each command, in order; then null. */
  let answers: Record<string, unknown[]>;
  const session = { fort_name: 'home' };
  const dialog = () => document.querySelector('[data-dialog="unsent"]') as HTMLElement & { open: boolean };
  const press = async (action: string) => {
    dialog().querySelector(`[data-action="${action}"]`)!.dispatchEvent(new CustomEvent('void-click', { detail: {} }));
    await settle();
  };
  const shown = () => [
    dialog().querySelector('void-dialog-title')!.textContent,
    dialog().querySelector('void-dialog-description')!.textContent,
    ...[...dialog().querySelectorAll('void-button')].map((b) => b.textContent!.trim()),
  ];

  beforeEach(() => {
    calls = [];
    answers = {};
    enterNative((command, args) => {
      calls.push([command, args]);
      return answers[command]?.shift() ?? null;
    });
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <UnsentDialog />, root);
  });
  afterEach(() => {
    answerUnsent(false);
    dispose();
    leaveNative();
    resetFortsForTests();
    document.body.innerHTML = '';
  });

  it('signs out without a question when nothing waits', async () => {
    expect(await oidcLogout('home')).toBe(true);
    expect(dialog().open).toBe(false);
    expect(calls).toEqual([['oidc_logout', { fort: 'home' }]]);
  });

  it('asks before signing out, and again when one more came', async () => {
    answers.oidc_logout = [{ waiting: 1 }, { waiting: 2 }];
    const done = oidcLogout('home');
    await settle();
    expect(dialog().open).toBe(true);
    expect(shown()).toEqual(['Sign out?', "1 message hasn't been sent. It will be deleted.", 'Cancel', 'Sign out']);
    expect(dialog().querySelector('[data-action="delete-unsent"]')!.getAttribute('color')).toBe('error');
    await press('delete-unsent');
    expect(shown()[1]).toBe("2 messages haven't been sent. They will be deleted.");
    await press('delete-unsent');
    expect(await done).toBe(true);
    expect(dialog().open).toBe(false);
    expect(calls.map(([, args]) => args)).toEqual([{ fort: 'home' }, { fort: 'home', discard: 1 }, { fort: 'home', discard: 2 }]);
  });

  it.each(['Cancel', 'Escape'])('keeps them with %s', async (how) => {
    answers.oidc_logout = [{ waiting: 2 }];
    const done = oidcLogout('home');
    await settle();
    if (how === 'Cancel') await press('keep-unsent');
    else dialog().dispatchEvent(new CustomEvent('void-close', { detail: {} }));
    expect(await done).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('asks before removing a fort', async () => {
    answers.remove_fort = [{ waiting: 3 }, { fort: 'other' }];
    const done = removeFort('home');
    await settle();
    expect(shown()).toEqual(['Remove home?', "3 messages haven't been sent. They will be deleted.", 'Cancel', 'Remove']);
    await press('delete-unsent');
    expect(await done).toBe('other');
    expect(calls.at(-1)).toEqual(['remove_fort', { fort: 'home', discard: 3 }]);
    answers.remove_fort = [{ waiting: 3 }];
    const kept = removeFort('home');
    await settle();
    await press('keep-unsent');
    expect(await kept).toBeNull();
  });

  it('asks before another account signs in, without saying whose messages they are', async () => {
    answers.complete_oidc_callback = [{ status: 'other_account', waiting: 1 }];
    answers.finish_sign_in = [{ status: 'other_account', waiting: 2 }, session];
    const done = completeOidcCallback('home', 'workfort://auth/callback?code=c');
    await settle();
    expect(shown()).toEqual(['Use another account?', "1 message from the other account hasn't been sent. It will be deleted.", 'Cancel', 'Continue']);
    await press('delete-unsent');
    expect(shown()[1]).toBe("2 messages from the other account haven't been sent. They will be deleted.");
    await press('delete-unsent');
    expect(await done).toEqual(session);
    expect(calls.slice(1)).toEqual([['finish_sign_in', { fort: 'home', discard: 1 }], ['finish_sign_in', { fort: 'home', discard: 2 }]]);
  });

  it('asks about a sign-in that the app completed, and says how it ended', async () => {
    const ended: unknown[] = [];
    const on = (e: Event) => ended.push((e as CustomEvent).detail);
    installHeldSignIn();
    window.addEventListener(NATIVE_SIGN_IN_EVENT, on);
    const held = () => window.dispatchEvent(new CustomEvent(NATIVE_SIGN_IN_EVENT, { detail: { fort: 'home', waiting: 1 } }));
    held();
    await settle();
    await press('keep-unsent');
    expect(calls).toEqual([['cancel_sign_in', { fort: 'home' }]]);
    answers.finish_sign_in = [session];
    held();
    await settle();
    await press('delete-unsent');
    expect(ended.slice(1)).toEqual([{ fort: 'home', cancelled: true }, { fort: 'home', waiting: 1 }, { fort: 'home' }]);
    window.removeEventListener(NATIVE_SIGN_IN_EVENT, on);
  });
});
