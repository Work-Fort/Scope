import { afterEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ desktop: true, openExternalUrl: vi.fn() }));
vi.mock('../mobile', async (original) => ({
  ...(await original<typeof import('../mobile')>()),
  isDesktopApp: () => host.desktop,
  openExternalUrl: host.openExternalUrl,
}));

import { createWizardDeps } from './deps';

const navigate = vi.fn();
const deps = () => createWizardDeps({ navigate, location: () => ({ pathname: '/', search: '?token=SECRET' }) });

afterEach(() => {
  host.desktop = true;
  vi.clearAllMocks();
});

describe('the first choices in the app', () => {
  it('opens the fixed WorkFort Cloud address, with nothing added', () => {
    deps().openCloudCreate!();
    expect(host.openExternalUrl.mock.calls).toEqual([['https://workfort.app']]);
  });

  it('offers no new account outside the desktop app', () => {
    host.desktop = false;
    expect(deps().openCloudCreate).toBeUndefined();
  });

  it('has no Quick Start yet, and signs in to an existing Fort at /forts/default', () => {
    expect(deps().startQuickLocal).toBeUndefined();
    deps().openTeamFort();
    expect(navigate).toHaveBeenCalledWith('/forts/default');
  });
});
