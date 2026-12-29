import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();

import { clearPendingDeepLink, pendingDeepLink } from './deep-link';
import { completeLocalOnboarding } from './local-onboarding';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

const agent = { agent_id: 'local-worker-onboarding', created: true, status: 'waking' };

describe('completeLocalOnboarding', () => {
  beforeEach(() => {
    enterNative(invoke);
    invoke.mockReset().mockResolvedValue(agent);
  });

  afterEach(() => {
    leaveNative();
    clearPendingDeepLink();
  });

  it('starts the agent, then opens #general of the local fort', async () => {
    const navigate = vi.fn(() => expect(invoke).toHaveBeenCalledTimes(1));
    await expect(completeLocalOnboarding({ navigate, location: { pathname: '/' } })).resolves.toEqual(agent);
    expect(invoke).toHaveBeenCalledWith('local_bootstrap_onboarding_agent', { profile: null });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/forts/local/chat?channel=general');
    // ServiceMount hands this to chat when it mounts.
    expect(pendingDeepLink()).toMatchObject({ serviceRoute: '/chat', channel: 'general' });
  });

  it('opens the local fort from another fort, also when chat is open there', async () => {
    const navigate = vi.fn();
    await completeLocalOnboarding({ navigate, location: { pathname: '/forts/home/chat', search: '?channel=ops' } });
    expect(navigate).toHaveBeenCalledWith('/forts/local/chat?channel=general');
  });

  it('passes the verified provider profile on', async () => {
    const profile = { account: 'anthropic', model: 'claude-sonnet-5-5' };
    await completeLocalOnboarding({ navigate: vi.fn(), location: { pathname: '/' }, profile });
    expect(invoke).toHaveBeenCalledWith('local_bootstrap_onboarding_agent', { profile });
  });

  it('stays put when the agent cannot be started', async () => {
    invoke.mockRejectedValue('starting the onboarding agent: no agent provider');
    const navigate = vi.fn();
    await expect(completeLocalOnboarding({ navigate, location: { pathname: '/' } })).rejects.toBe(
      'starting the onboarding agent: no agent provider',
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does nothing outside the desktop app', async () => {
    leaveNative();
    const navigate = vi.fn();
    await expect(completeLocalOnboarding({ navigate, location: { pathname: '/' } })).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
});
