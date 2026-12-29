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
  vi.unstubAllGlobals();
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

describe('setting up a project', () => {
  const answer = (services: unknown[]) =>
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ fort: 'local', services, conflicts: [] })));
  const flow = { name: 'flow', label: 'Flow', route: '/work', ui: true, connected: true };

  it('opens Flow at the route the local fort gives it', async () => {
    answer([{ ...flow, name: 'hive', route: '/hive' }, flow]);
    await deps().openNewProject();
    expect(fetch).toHaveBeenCalledWith('/forts/local/api/services');
    expect(navigate.mock.calls).toEqual([['/forts/local/work']]);
  });

  it('opens the fort when Flow has no page', async () => {
    answer([{ ...flow, ui: false }]);
    await deps().openNewProject();
    expect(navigate.mock.calls).toEqual([['/forts/local']]);
  });

  it("opens the fort when its services can't be read", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 502 })));
    await deps().openNewProject();
    expect(navigate.mock.calls).toEqual([['/forts/local']]);
  });
});
