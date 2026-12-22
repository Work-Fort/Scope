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

  beforeEach(() => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    vi.spyOn(mobile, 'isTauri').mockReturnValue(true);
    vi.spyOn(mobile, 'getOidcSession').mockResolvedValue(null);
    vi.spyOn(mobile, 'cancelOidcLoopback').mockResolvedValue(undefined);
    login = vi
      .spyOn(mobile, 'startFortLogin')
      .mockResolvedValue({ status: 'ready', auth_url: 'https://id.example.com/authorize', state: 's' });
    openUrl = vi.spyOn(mobile, 'openOidcUrl').mockImplementation(() => {});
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

  it('waits for the button after signing out', async () => {
    vi.spyOn(variant, 'builtInFortUrl').mockReturnValue(FORT);
    variant.markSignedOut();
    start();
    await settle();
    expect(login).not.toHaveBeenCalled();
    document.querySelector('void-button')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1));
  });
});
