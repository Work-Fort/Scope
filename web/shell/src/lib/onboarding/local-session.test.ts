import { beforeEach, describe, expect, it, vi } from 'vitest';

const mobile = vi.hoisted(() => ({
  checkOidcSession: vi.fn(),
  completeOidcCallback: vi.fn(),
  consumePendingCallbackUrl: vi.fn(),
  getOidcSession: vi.fn(),
  openOidcUrl: vi.fn(),
  startFortLogin: vi.fn(),
}));
vi.mock('../mobile', () => mobile);

import { ensureLocalSession } from './local-session';

const PYLON = 'http://127.0.0.1:16180';
const SHARKFIN = 'http://127.0.0.1:16181';
const REDIRECT = 'http://127.0.0.1:16199/auth/callback';
const CALLBACK = `${REDIRECT}?code=c&state=s`;

beforeEach(() => {
  vi.resetAllMocks();
  mobile.checkOidcSession.mockResolvedValue({ authenticated: false });
  mobile.consumePendingCallbackUrl.mockReturnValue(CALLBACK);
  mobile.startFortLogin.mockResolvedValue({ status: 'ready', auth_url: 'http://auth', state: 's' });
});

describe('ensureLocalSession', () => {
  it.each([
    ['the first sign-in', PYLON],
    ['a later sign-in, after Sharkfin was saved as the server', SHARKFIN],
  ])('signs in through Pylon for %s', async (_name, server_url) => {
    mobile.getOidcSession.mockResolvedValue({
      server_url,
      issuer_url: PYLON,
      client_id: 'workfort-app',
      redirect_uri: REDIRECT,
    });
    await ensureLocalSession();
    expect(mobile.startFortLogin).toHaveBeenCalledWith({
      fort: 'local',
      fortUrl: PYLON,
      redirectUri: REDIRECT,
    });
    expect(mobile.openOidcUrl).toHaveBeenCalledWith('http://auth');
    expect(mobile.completeOidcCallback).toHaveBeenCalledWith('local', CALLBACK);
  });

  it('fails at once when the browser does not open', async () => {
    mobile.getOidcSession.mockResolvedValue({ issuer_url: PYLON, redirect_uri: REDIRECT });
    mobile.consumePendingCallbackUrl.mockReturnValue(null);
    mobile.openOidcUrl.mockRejectedValue('no browser');
    await expect(ensureLocalSession(1_000)).rejects.toBe('no browser');
    expect(mobile.completeOidcCallback).not.toHaveBeenCalled();
  });

  it('does nothing when the user is signed in', async () => {
    mobile.checkOidcSession.mockResolvedValue({ authenticated: true });
    await ensureLocalSession();
    expect(mobile.startFortLogin).not.toHaveBeenCalled();
  });
});
