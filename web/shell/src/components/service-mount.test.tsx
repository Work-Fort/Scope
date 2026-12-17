import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAtRoute } from '../test-router';
import ServiceMount from './service-mount';
import { loadServiceModule, type ServiceModule } from '../lib/remotes';

vi.mock('../lib/remotes', () => ({ loadServiceModule: vi.fn() }));

function fakeModule(): ServiceModule {
  return {
    mount: vi.fn((el: HTMLElement) => el.append(Object.assign(document.createElement('p'), { textContent: 'remote' }))),
    unmount: vi.fn(),
    manifest: { name: 'chat', label: 'Chat', route: '/chat', display: 'nav' },
  };
}

describe('ServiceMount', () => {
  let dispose: (() => void) | undefined;

  const start = (onModule?: (mod: ServiceModule | null) => void) => {
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      '/forts/home/chat/general?x=1',
      () => <ServiceMount name="chat" label="Chat" connected onModule={onModule} />,
      root,
    ));
  };

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    vi.mocked(loadServiceModule).mockReset();
  });

  it('mounts the remote with the fort, API base and route, and unmounts it on dispose', async () => {
    const mod = fakeModule();
    vi.mocked(loadServiceModule).mockResolvedValue(mod);
    const onModule = vi.fn();
    start(onModule);

    await vi.waitFor(() => expect(mod.mount).toHaveBeenCalledTimes(1));
    expect(loadServiceModule).toHaveBeenCalledWith('chat');
    expect(vi.mocked(mod.mount).mock.calls[0][1]).toEqual({
      fort: 'home',
      apiBase: '/forts/home/api/chat',
      connected: true,
      route: '/forts/home/chat/general?x=1',
    });
    expect(onModule).toHaveBeenCalledWith(mod);
    expect(document.body.textContent).toContain('remote');

    const container = vi.mocked(mod.mount).mock.calls[0][0];
    dispose!();
    dispose = undefined;
    expect(mod.unmount).toHaveBeenCalledWith(container);
  });

  it('shows the unavailable fallback when the remote fails to load', async () => {
    vi.mocked(loadServiceModule).mockRejectedValue(new Error('offline'));
    start();
    await vi.waitFor(() => expect(document.querySelector('void-error-fallback')).not.toBeNull());
  });
});
