import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import SignInForm from './sign-in-form';
import * as variant from '../lib/app-variant';
import * as mobile from '../lib/mobile';

const FORT = 'https://fort.example.com';

describe('SignInForm', () => {
  let dispose: (() => void) | undefined;
  let login: ReturnType<typeof vi.spyOn>;
  let openUrl: ReturnType<typeof vi.spyOn>;
  let cancel: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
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
  });

  const start = () => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <SignInForm fort="default" onComplete={() => {}} />, root);
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('asks for the address in the normal build and waits for the user', async () => {
    start();
    await settle();
    expect(document.querySelector('void-input[name="fort_url"]')).not.toBeNull();
    expect(document.querySelector('void-accordion')).not.toBeNull();
    expect(login).not.toHaveBeenCalled();
  });

  it('opens the login of the built-in fort at once, without other choices', async () => {
    vi.spyOn(variant, 'builtInFortUrl').mockReturnValue(FORT);
    start();
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://id.example.com/authorize'));
    expect(login).toHaveBeenCalledTimes(1);
    expect(login.mock.calls[0][0]).toMatchObject({ fort: 'default', fortUrl: FORT, allowInsecureHttp: false });
    expect(document.querySelector('void-input[name="fort_url"]')).toBeNull();
    expect(document.querySelector('void-accordion')).toBeNull();
  });

  it.each([['Google Play', true], ['the normal', false]])('offers HTTP after a warning in %s build', async (_, play) => {
    vi.spyOn(variant, 'isPlayBuild').mockReturnValue(play);
    const http = 'http://fort.example.com';
    login.mockResolvedValueOnce({ status: 'http_fallback_required', http_url: http, https_url: FORT, reason: 'refused' });
    start();
    document.querySelector('void-input[name="fort_url"]')!
      .dispatchEvent(new CustomEvent('void-input', { detail: { value: 'fort.example.com' } }));
    await settle();
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    const button = () => [...document.querySelectorAll('void-button')].find((b) => b.textContent === 'Continue over HTTP');
    await vi.waitFor(() => expect(button()).toBeDefined());
    expect(document.body.textContent).toContain('does not encrypt');
    expect(login.mock.calls[0][0]).toMatchObject({ allowInsecureHttp: false });
    button()!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(2));
    expect(login.mock.calls[1][0]).toMatchObject({ fortUrl: http, allowInsecureHttp: true });
  });

  it('offers no way to create an account in the Google Play build', async () => {
    vi.spyOn(variant, 'isPlayBuild').mockReturnValue(true);
    start();
    await settle();
    expect(document.querySelector('void-input[name="fort_url"]')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/create|sign.?up|register|new account/i);
    expect(document.querySelector('a')).toBeNull();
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

  it('waits for the button after signing out', async () => {
    vi.spyOn(variant, 'builtInFortUrl').mockReturnValue(FORT);
    variant.markSignedOut();
    start();
    await settle();
    expect(login).not.toHaveBeenCalled();
    document.querySelector('void-button')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1));
  });

  describe('trying again', () => {
    const AUTH = 'https://id.example.com/authorize';
    const main = () => document.querySelector('void-button')!;
    const action = (name: string) => document.querySelector(`[data-action="${name}"]`);
    const click = (el: Element | null) =>
      el!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    const idle = () => vi.waitFor(() => expect(main().textContent).toBe('Sign In'));

    beforeEach(() => {
      vi.spyOn(variant, 'builtInFortUrl').mockReturnValue(FORT);
    });

    it('opens the browser again on a second sign-in after an abandoned one', async () => {
      start();
      await vi.waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(action('reopen-browser')).not.toBeNull());
      login.mockResolvedValue({ status: 'ready', auth_url: `${AUTH}?2`, state: 's2' });
      click(main());
      await vi.waitFor(() => expect(openUrl).toHaveBeenLastCalledWith(`${AUTH}?2`));
      await idle();
    });

    it('is ready again even when the browser launch never answers', async () => {
      openUrl.mockReturnValue(new Promise(() => {}));
      start();
      await vi.waitFor(() => expect(action('reopen-browser')).not.toBeNull());
      await idle();
    });

    it('shows a failed browser launch and opens the same page again', async () => {
      openUrl.mockRejectedValueOnce('no browser');
      start();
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
      start();
      await vi.waitFor(() => expect(action('copy-sign-in-link')).not.toBeNull());
      click(action('copy-sign-in-link'));
      await vi.waitFor(() => expect(document.body.textContent).toContain('Copied'));
      expect(writeText).toHaveBeenCalledWith(AUTH);
    });

    it('cancels a waiting sign-in', async () => {
      start();
      await vi.waitFor(() => expect(action('reopen-browser')).not.toBeNull());
      click(action('cancel-sign-in'));
      await vi.waitFor(() => expect(action('reopen-browser')).toBeNull());
      expect(cancel).toHaveBeenCalledTimes(1);
      await idle();
    });

    it('cancels a hung lookup and ignores its late answer', async () => {
      let answer!: (r: mobile.StartFortLoginResponse) => void;
      login.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      start();
      await vi.waitFor(() => expect(main().textContent).toBe('Connecting...'));
      click(action('cancel-sign-in'));
      await idle();
      expect(cancel).toHaveBeenCalledTimes(1);

      login.mockResolvedValue({ status: 'ready', auth_url: `${AUTH}?2`, state: 's2' });
      click(main());
      await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith(`${AUTH}?2`));
      answer({ status: 'ready', auth_url: `${AUTH}?late`, state: 's' });
      await settle();
      expect(openUrl).toHaveBeenCalledTimes(1);
    });
  });
});
