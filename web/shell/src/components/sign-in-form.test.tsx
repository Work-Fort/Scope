import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import SignInForm from './sign-in-form';
import * as mobile from '../lib/mobile';
import { enterNative, leaveNative } from '../lib/native.fixture';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

const FORT = 'https://fort.example.com';

describe('SignInForm', () => {
  let dispose: (() => void) | undefined;
  let login: ReturnType<typeof vi.spyOn>;
  let openUrl: ReturnType<typeof vi.spyOn>;
  let cancel: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    enterNative(async () => null);
    vi.spyOn(mobile, 'getOidcSession').mockResolvedValue(null);
    cancel = vi.spyOn(mobile, 'cancelOidcLoopback').mockResolvedValue(undefined);
    login = vi
      .spyOn(mobile, 'startFortLogin')
      .mockResolvedValue({ status: 'ready', auth_url: 'https://id.example.com/authorize', state: 's' });
    openUrl = vi.spyOn(mobile, 'openOidcUrl').mockResolvedValue(undefined);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    leaveNative();
  });

  const start = () => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <SignInForm fort="default" onComplete={() => {}} />, root);
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('asks for the address and waits for the user', async () => {
    start();
    await settle();
    expect(document.querySelector('void-input[name="fort_url"]')).not.toBeNull();
    expect(document.querySelector('void-accordion')).not.toBeNull();
    const server = document.querySelector('void-input[name="server_url"]')!;
    expect(server.getAttribute('placeholder')).toBe('https://fort.example.com');
    expect(server.closest('void-field')!.getAttribute('label')).toBe('Server URL');
    expect(login).not.toHaveBeenCalled();
  });

  it('follows a sign-in that the host completed by itself', async () => {
    const done = vi.fn();
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <SignInForm fort="default" onComplete={done} />, root);
    await settle();
    const ended = (detail: mobile.NativeSignIn) =>
      window.dispatchEvent(new CustomEvent(mobile.NATIVE_SIGN_IN_EVENT, { detail }));
    ended({ fort: 'other' });
    ended({ fort: 'default', error: 'The sign-in was refused' });
    await settle();
    expect(done).not.toHaveBeenCalled();
    expect(document.querySelector('void-banner')!.textContent).toContain('The sign-in was refused');
    ended({ fort: 'default' });
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('asks before it signs in over plain HTTP, and goes on once the user agrees', async () => {
    const answer = { status: 'http_fallback_required', http_url: 'http://fort.lan', https_url: 'https://fort.lan', reason: 'refused' } as const;
    login.mockResolvedValueOnce(answer);
    start();
    await settle();
    const input = document.querySelector('void-input[name="fort_url"]')!;
    input.dispatchEvent(new CustomEvent('void-input', { bubbles: true, detail: { value: 'fort.lan' } }));
    await settle();
    input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('void-banner')?.textContent).toContain('http://fort.lan responded over plain HTTP'));
    expect(login).toHaveBeenLastCalledWith(expect.objectContaining({ fortUrl: 'fort.lan', allowInsecureHttp: false }));
    expect(openUrl).not.toHaveBeenCalled();
    const agree = [...document.querySelectorAll('void-banner void-button')].find((b) => b.textContent === 'Continue over HTTP')!;
    agree.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1));
    expect(login).toHaveBeenLastCalledWith(expect.objectContaining({ fortUrl: 'http://fort.lan', allowInsecureHttp: true }));
  });

  describe('trying again', () => {
    const AUTH = 'https://id.example.com/authorize';
    const main = () => document.querySelector('void-button[type="submit"]')!;
    const action = (name: string) => document.querySelector(`[data-action="${name}"]`);
    const click = (el: Element | null) =>
      el!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    const submit = () => main().closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const idle = () => vi.waitFor(() => expect(main().textContent).toBe('Sign In'));

    /** Shows the form, enters the fort's address and presses Sign In. */
    const signIn = async () => {
      start();
      await settle();
      const input = document.querySelector('void-input[name="fort_url"]') as HTMLElement & { value: string };
      input.value = FORT;
      for (const type of ['void-input', 'void-change', 'input']) {
        input.dispatchEvent(new CustomEvent(type, { bubbles: true, detail: { value: FORT } }));
      }
      await settle();
      submit();
    };

    it('opens the browser again on a second sign-in after an abandoned one', async () => {
      await signIn();
      await vi.waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(action('reopen-browser')).not.toBeNull());
      login.mockResolvedValue({ status: 'ready', auth_url: `${AUTH}?2`, state: 's2' });
      submit();
      await vi.waitFor(() => expect(openUrl).toHaveBeenLastCalledWith(`${AUTH}?2`));
      await idle();
    });

    it('is ready again even when the browser launch never answers', async () => {
      openUrl.mockReturnValue(new Promise(() => {}));
      await signIn();
      await vi.waitFor(() => expect(action('reopen-browser')).not.toBeNull());
      await idle();
    });

    it('shows a failed browser launch and opens the same page again', async () => {
      openUrl.mockRejectedValueOnce('no browser');
      await signIn();
      await vi.waitFor(() => expect(document.body.textContent).toContain('Could not open your browser (no browser)'));
      await idle();
      click(action('reopen-browser'));
      await vi.waitFor(() => expect(document.body.textContent).not.toContain('Could not open'));
      expect(openUrl.mock.calls).toEqual([[AUTH], [AUTH]]);
      expect(login).toHaveBeenCalledTimes(1);
    });

    it('copies the sign-in link', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
      await signIn();
      await vi.waitFor(() => expect(action('copy-sign-in-link')).not.toBeNull());
      click(action('copy-sign-in-link'));
      await vi.waitFor(() => expect(document.body.textContent).toContain('Copied'));
      expect(writeText).toHaveBeenCalledWith(AUTH);
    });

    it('cancels a waiting sign-in', async () => {
      await signIn();
      await vi.waitFor(() => expect(action('reopen-browser')).not.toBeNull());
      click(action('cancel-sign-in'));
      await vi.waitFor(() => expect(action('reopen-browser')).toBeNull());
      expect(cancel).toHaveBeenCalledTimes(1);
      await idle();
    });

    it('cancels a hung lookup and ignores its late answer', async () => {
      let answer!: (r: mobile.StartFortLoginResponse) => void;
      login.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      await signIn();
      await vi.waitFor(() => expect(main().textContent).toBe('Connecting...'));
      click(action('cancel-sign-in'));
      await idle();
      expect(cancel).toHaveBeenCalledTimes(1);

      login.mockResolvedValue({ status: 'ready', auth_url: `${AUTH}?2`, state: 's2' });
      submit();
      await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith(`${AUTH}?2`));
      answer({ status: 'ready', auth_url: `${AUTH}?late`, state: 's' });
      await settle();
      expect(openUrl).toHaveBeenCalledTimes(1);
    });
  });
});
