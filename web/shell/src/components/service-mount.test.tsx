import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderAtRoute } from '../test-router';
import ServiceMount from './service-mount';
import type { SidebarMount } from './shell-layout';
import { loadServiceModule, registerNewRemotes, resetLoadedRemoteInfo, type ServiceModule } from '../lib/remotes';
import { loadRemote } from '@module-federation/runtime';
import { createSignal, flush, Show } from 'solid-js';
import {
  clearPendingDeepLink,
  parseDeepLink,
  pendingDeepLink,
  setPendingDeepLink,
} from '../lib/deep-link';

vi.mock('@module-federation/runtime', () => ({ init: vi.fn(), registerRemotes: vi.fn(), loadRemote: vi.fn() }));
vi.mock('../lib/remotes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/remotes')>()),
  loadServiceModule: vi.fn(),
}));

function fakeModule(): ServiceModule {
  return {
    mount: vi.fn((el: HTMLElement) => el.append(Object.assign(document.createElement('p'), { textContent: 'remote' }))),
    unmount: vi.fn(),
    manifest: { name: 'chat', label: 'Chat', route: '/chat', display: 'nav' },
  };
}

describe('ServiceMount', () => {
  let dispose: (() => void) | undefined;

  const start = (onModule?: (mod: ServiceModule | null) => void, path = '/forts/home/chat/general?x=1') => {
    const root = document.createElement('div');
    document.body.append(root);
    let history;
    ({ dispose, history } = renderAtRoute(
      path,
      () => <ServiceMount name="chat" label="Chat" connected onModule={onModule} />,
      root,
    ));
    return history;
  };

  afterEach(() => {
    clearPendingDeepLink();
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

  it('names the app while its remote loads, and clears that once it is there', async () => {
    const mod = fakeModule();
    let arrive!: (m: ServiceModule) => void;
    vi.mocked(loadServiceModule).mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    start();
    await vi.waitFor(() => expect(document.querySelector('.loading-view__text')?.textContent).toBe('Loading Chat'));
    arrive(mod);
    await vi.waitFor(() => expect(document.body.textContent).toContain('remote'));
    expect(document.querySelector('[data-loading-view]')).toBeNull();
  });

  it("shows Chat's shapes in the page and the sidebar until its module is there", async () => {
    const mod = fakeModule();
    let arrive!: (m: ServiceModule) => void;
    vi.mocked(loadServiceModule).mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    let sidebar: SidebarMount | undefined;
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      '/forts/home/chat',
      () => <ServiceMount name="sharkfin" label="Chat" connected route="/chat" onSidebar={(update) => { sidebar = update(sidebar); }} />,
      root,
    ));
    await vi.waitFor(() => expect(sidebar?.shapes).toBeDefined());
    expect(root.querySelectorAll('.chat-shapes__message')).toHaveLength(7);
    expect(root.querySelector('void-spinner')).toBeNull();
    arrive(mod);
    await vi.waitFor(() => expect(root.textContent).toContain('remote'));
    expect(root.querySelector('.chat-shapes')).toBeNull();
    await vi.waitFor(() => expect(sidebar).toBeUndefined());
  });

  it("leaves Chat's own sidebar alone when the shapes go", async () => {
    let arrive!: (m: ServiceModule) => void;
    vi.mocked(loadServiceModule).mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    const own: SidebarMount = { mount() {}, unmount() {} };
    let sidebar: SidebarMount | undefined;
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      '/forts/home/chat',
      () => <ServiceMount name="sharkfin" label="Chat" connected route="/chat" onModule={() => { sidebar = own; }} onSidebar={(update) => { sidebar = update(sidebar); }} />,
      root,
    ));
    await vi.waitFor(() => expect(sidebar?.shapes).toBeDefined());
    arrive(fakeModule());
    await vi.waitFor(() => expect(root.textContent).toContain('remote'));
    await new Promise((r) => setTimeout(r, 0));
    expect(sidebar).toBe(own);
  });

  it('shows the next app as loading, not the last one as if frozen, and mounts it', async () => {
    const chat = fakeModule();
    const next: ServiceModule = {
      ...fakeModule(),
      mount: vi.fn((el: HTMLElement) => el.append('drive page')),
      manifest: { name: 'drive', label: 'Drive', route: '/drive', display: 'nav' },
    };
    let arrive!: (m: ServiceModule) => void;
    vi.mocked(loadServiceModule).mockImplementation((name) =>
      name === 'chat' ? Promise.resolve(chat) : new Promise((resolve) => { arrive = resolve; }));
    const [svc, setSvc] = createSignal({ name: 'chat', label: 'Chat' });
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      '/forts/home/chat',
      () => <ServiceMount name={svc().name} label={svc().label} connected />,
      root,
    ));
    await vi.waitFor(() => expect(root.textContent).toContain('remote'));

    setSvc({ name: 'drive', label: 'Drive' });
    flush();
    await vi.waitFor(() => expect(root.querySelector('.loading-view__text')?.textContent).toBe('Loading Drive'));
    expect(root.textContent).not.toContain('remote');

    arrive(next);
    await vi.waitFor(() => expect(root.textContent).toBe('drive page'));
    expect(chat.unmount).toHaveBeenCalledTimes(1);
    expect(next.mount).toHaveBeenCalledTimes(1);
  });

  it('shows the unavailable fallback when the remote fails to load', async () => {
    vi.mocked(loadServiceModule).mockRejectedValue(new Error('offline'));
    start();
    await vi.waitFor(() => expect(document.querySelector('void-error-fallback')).not.toBeNull());
  });

  it('contains an error thrown by mount, so the rest of the shell keeps updating', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mod = fakeModule();
    vi.mocked(mod.mount).mockImplementation((el) => {
      el.append('half rendered');
      throw new TypeError('ey is not a function');
    });
    vi.mocked(loadServiceModule).mockResolvedValue(mod);
    const onModule = vi.fn();
    const [label, setLabel] = createSignal('Chat');
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      '/forts/home/chat',
      () => (
        <>
          <p id="outside">{label()}</p>
          <ServiceMount name="chat" label="Chat" connected onModule={onModule} />
        </>
      ),
      root,
    ));

    await vi.waitFor(() => expect(document.querySelector('void-error-fallback')).not.toBeNull());
    expect(document.body.textContent).not.toContain('half rendered');
    expect(onModule).toHaveBeenLastCalledWith(null);
    expect(error).toHaveBeenCalled();

    // Solid stops every update after an uncaught effect error.
    setLabel('Still live');
    flush();
    expect(document.querySelector('#outside')!.textContent).toBe('Still live');
    dispose!();
    dispose = undefined;
    expect(mod.unmount).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('does not reload or remount when the service object is replaced with the same name', async () => {
    const mod = fakeModule();
    vi.mocked(loadServiceModule).mockResolvedValue(mod);
    const [svc, setSvc] = createSignal({ name: 'chat', label: 'Chat', connected: true });
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      '/forts/home/chat',
      () => <ServiceMount name={svc().name} label={svc().label} connected={svc().connected} />,
      root,
    ));
    await vi.waitFor(() => expect(mod.mount).toHaveBeenCalledTimes(1));

    // Service polls hand out a fresh object each time.
    for (let i = 0; i < 3; i++) {
      setSvc({ name: 'chat', label: 'Chat', connected: i % 2 === 0 });
      flush();
      await new Promise((r) => setTimeout(r, 0));
    }

    expect(loadServiceModule).toHaveBeenCalledTimes(1);
    expect(mod.mount).toHaveBeenCalledTimes(1);
    expect(mod.unmount).not.toHaveBeenCalled();
  });

  it('delivers a pending deep link on mount without putting it in the URL', async () => {
    const mod = fakeModule();
    vi.mocked(loadServiceModule).mockResolvedValue(mod);
    setPendingDeepLink(parseDeepLink('/chat?channel=ops&seq=4'));
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-channel', listener);
    try {
      const history = start(undefined, '/forts/home/chat');
      await vi.waitFor(() => expect(mod.mount).toHaveBeenCalledTimes(1));
      expect(vi.mocked(mod.mount).mock.calls[0][1].route).toBe('/forts/home/chat?channel=ops&seq=4');
      await vi.waitFor(() => expect(seen).toEqual([{ channel: 'ops', messageId: null, seq: '4' }]));
      expect(pendingDeepLink()).toBeNull();
      expect(history.get()).toBe('/forts/home/chat');
    } finally {
      window.removeEventListener('workfort:open-channel', listener);
    }
  });

  it('mounts with a directly loaded chat target, then strips the jump from the URL', async () => {
    const mod = fakeModule();
    vi.mocked(loadServiceModule).mockResolvedValue(mod);
    const history = start(undefined, '/forts/home/chat?channel=ops&message_id=9&x=1#top');
    await vi.waitFor(() => expect(mod.mount).toHaveBeenCalledTimes(1));
    expect(vi.mocked(mod.mount).mock.calls[0][1].route).toBe(
      '/forts/home/chat?channel=ops&message_id=9&x=1#top',
    );
    // The jump goes; the shallow channel stays for reload and restart.
    await vi.waitFor(() => expect(history.get()).toBe('/forts/home/chat?channel=ops&x=1#top'));
    // Stripping the URL does not remount the MFE.
    await new Promise((r) => setTimeout(r, 0));
    expect(mod.mount).toHaveBeenCalledTimes(1);
    expect(mod.unmount).not.toHaveBeenCalled();
  });

  it.each([
    ['/forts/home/chat?channel=ops&seq=42', '/forts/home/chat?channel=ops&seq=42', '/forts/home/chat?channel=ops'],
    ['/forts/home/chat/c/ops/42', '/forts/home/chat?channel=ops&seq=42', '/forts/home/chat?channel=ops'],
    ['/forts/home/chat/c/my%20room', '/forts/home/chat?channel=my+room', '/forts/home/chat?channel=my+room'],
  ])('mounts %s with the channel and seq, and keeps only the channel in the URL', async (path, route, url) => {
    const mod = fakeModule();
    vi.mocked(loadServiceModule).mockResolvedValue(mod);
    const history = start(undefined, path);
    await vi.waitFor(() => expect(mod.mount).toHaveBeenCalledTimes(1));
    expect(vi.mocked(mod.mount).mock.calls[0][1].route).toBe(route);
    await vi.waitFor(() => expect(history.get()).toBe(url));
    await new Promise((r) => setTimeout(r, 0));
    expect(mod.mount).toHaveBeenCalledTimes(1);
    expect(mod.unmount).not.toHaveBeenCalled();
  });

  it('keeps a shallow chat URL (?channel, ?view) untouched on mount', async () => {
    const mod = fakeModule();
    vi.mocked(loadServiceModule).mockResolvedValue(mod);
    const history = start(undefined, '/forts/home/chat?channel=scope&view=feed');
    await vi.waitFor(() => expect(mod.mount).toHaveBeenCalledTimes(1));
    expect(vi.mocked(mod.mount).mock.calls[0][1].route).toBe('/forts/home/chat?channel=scope&view=feed');
    await new Promise((r) => setTimeout(r, 0));
    expect(history.get()).toBe('/forts/home/chat?channel=scope&view=feed');
  });
});

describe('ServiceMount returning to a loaded app', () => {
  type Services = Parameters<typeof registerNewRemotes>[1];
  const service = (name: string, extra = {}) => ({
    name, label: name, route: `/${name}`, enabled: true, connected: true, ui: true, from_pylon: true, ...extra,
  });
  const register = (...services: object[]) => registerNewRemotes('home', services as Services);
  const skeleton = () => document.querySelector('[data-loading-view]');

  function appModule(name: string): ServiceModule {
    return {
      mount: vi.fn((el: HTMLElement) => el.append(Object.assign(document.createElement('p'), { textContent: `${name} app` }))),
      unmount: vi.fn(),
      manifest: { name, label: name, route: `/${name}`, display: 'nav' },
    };
  }

  let dispose: (() => void) | undefined;
  let mods: Record<string, ServiceModule>;

  /** Renders ServiceMount for the app that the returned setter chooses; `null` shows another page. */
  const start = (first: string) => {
    const [name, setName] = createSignal<string | null>(first);
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      `/forts/home/${first}`,
      () => (
        <Show when={name()} fallback={<p>other page</p>}>
          {(n) => <ServiceMount name={n()} label={n()} connected />}
        </Show>
      ),
      root,
    ));
    // Only what happens synchronously: no microtask runs before it returns.
    return (next: string | null) => {
      setName(next);
      flush();
    };
  };

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../lib/remotes')>('../lib/remotes');
    vi.mocked(loadServiceModule).mockReset().mockImplementation(actual.loadServiceModule);
    mods = { flow: appModule('flow'), hive: appModule('hive') };
    vi.mocked(loadRemote).mockReset().mockImplementation(async (id) => mods[id.split('/')[0]] as never);
    register(service('flow'), service('hive'));
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    resetLoadedRemoteInfo();
  });

  it('loads an app asynchronously on the first visit, with the loading fallback', async () => {
    start('flow');
    flush();
    expect(skeleton()).not.toBeNull();
    expect(mods.flow.mount).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mods.flow.mount).toHaveBeenCalledTimes(1));
    expect(loadRemote).toHaveBeenCalledExactlyOnceWith('flow/index');
    expect(skeleton()).toBeNull();
  });

  it('mounts a loaded app synchronously on return, without loadRemote or the loading fallback', async () => {
    const show = start('flow');
    await vi.waitFor(() => expect(mods.flow.mount).toHaveBeenCalledTimes(1));
    show('hive');
    await vi.waitFor(() => expect(mods.hive.mount).toHaveBeenCalledTimes(1));
    expect(loadRemote).toHaveBeenCalledTimes(2);

    show('flow');
    expect(skeleton()).toBeNull();
    expect(mods.hive.unmount).toHaveBeenCalledTimes(1);
    expect(mods.flow.mount).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toBe('flow app');
    expect(loadRemote).toHaveBeenCalledTimes(2);
  });

  it('mounts a loaded app synchronously when ServiceMount itself is created again', async () => {
    const show = start('flow');
    await vi.waitFor(() => expect(mods.flow.mount).toHaveBeenCalledTimes(1));
    show(null);
    expect(mods.flow.unmount).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toBe('other page');

    show('flow');
    expect(skeleton()).toBeNull();
    expect(mods.flow.mount).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toBe('flow app');
    expect(loadRemote).toHaveBeenCalledTimes(1);
  });

  it('returns to a loaded app while another one is still loading', async () => {
    const show = start('flow');
    await vi.waitFor(() => expect(mods.flow.mount).toHaveBeenCalledTimes(1));
    let finish!: (mod: ServiceModule) => void;
    vi.mocked(loadRemote).mockImplementationOnce(() => new Promise((r) => (finish = r as typeof finish)));
    show('hive');
    await vi.waitFor(() => expect(loadRemote).toHaveBeenCalledTimes(2));
    show('flow');
    finish(mods.hive);
    await new Promise((r) => setTimeout(r, 0));
    flush();
    expect(skeleton()).toBeNull();
    expect(document.body.textContent).toBe('flow app');
    expect(mods.hive.mount).not.toHaveBeenCalled();
  });

  it('blocks a loaded app that became refused, instead of using its loaded module', async () => {
    const show = start('flow');
    await vi.waitFor(() => expect(mods.flow.mount).toHaveBeenCalledTimes(1));
    show('hive');
    await vi.waitFor(() => expect(mods.hive.mount).toHaveBeenCalledTimes(1));

    register(service('flow', { project_id: 'prj_1' }), service('hive'));
    show('flow');
    await vi.waitFor(() => expect(document.querySelector('void-error-fallback')).not.toBeNull());
    expect(mods.flow.mount).toHaveBeenCalledTimes(1);
    expect(loadRemote).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain('flow app');
  });
});
