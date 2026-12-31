import { describe, expect, it, vi } from 'vitest';
import { createLocalAppBackend, installInputs, installSpec } from './local-apps';
import { appLauncherBackend, initialDeployInputs, setAppLauncherBackend, validateDeployInputs } from './app-deploy';
import { exampleApp } from './app-catalog.fixture';
import type { CatalogApp } from './app-catalog';

const app = exampleApp() as unknown as CatalogApp;

describe('Local WorkFort app backend', () => {
  it('calls the local_app_* commands with argument names of the app', async () => {
    const invoke = vi.fn(async (cmd: string) => (cmd === 'local_app_install' ? { url: 'http://workfort-app-example-app:8080' } : cmd === 'local_app_logs' ? 'log' : null));
    const b = createLocalAppBackend(invoke as never);
    const inputs = { env: { OIDC_ISSUER: 'http://127.0.0.1:16180', MEDIA_SIGNING_KEY: '' }, binds: { library: ' /srv/lib ' } };
    expect(await b.launch(app, inputs, 'src_1')).toEqual({ url: 'http://workfort-app-example-app:8080' });
    expect(invoke).toHaveBeenCalledWith('local_app_install', {
      spec: { name: 'example-app', label: 'Example App', version: '0.1.0', container: app.container },
      inputs: { env: { OIDC_ISSUER: 'http://127.0.0.1:16180' }, binds: { library: '/srv/lib' } },
      source: 'src_1',
    });
    await b.oidcContext();
    expect(invoke).toHaveBeenLastCalledWith('local_app_oidc_context', undefined);
    await b.pickDirectory('Pick');
    expect(invoke).toHaveBeenLastCalledWith('local_pick_directory', { title: 'Pick' });
    await b.list();
    expect(invoke).toHaveBeenLastCalledWith('local_app_list', undefined);
    await b.start('x');
    expect(invoke).toHaveBeenLastCalledWith('local_app_start', { name: 'x' });
    await b.stop('x');
    expect(invoke).toHaveBeenLastCalledWith('local_app_stop', { name: 'x' });
    expect(await b.logs('x')).toBe('log');
    expect(invoke).toHaveBeenLastCalledWith('local_app_logs', { name: 'x', tail: 500 });
    await b.uninstall('x', true);
    expect(invoke).toHaveBeenLastCalledWith('local_app_uninstall', { name: 'x', removeData: true });
  });

  it('turns command error strings into Errors', async () => {
    const b = createLocalAppBackend((async () => {
      throw 'Local WorkFort is not running; start it first';
    }) as never);
    await expect(b.list()).rejects.toThrow('Local WorkFort is not running');
  });

  it('sends only filled-in values', () => {
    expect(installSpec(app).container.image).toBe('ghcr.io/example-org/example-app:0.1.0');
    expect(installInputs(app, { env: { MEDIA_SIGNING_KEY: '  ', UNKNOWN: 'x' }, binds: { library: '', other: '/x' } })).toEqual({ env: {}, binds: {} });
  });

  it('is only offered for the Local WorkFort fort', () => {
    const b = createLocalAppBackend((async () => null) as never);
    setAppLauncherBackend(b);
    try {
      expect(appLauncherBackend('local')).toBe(b);
      expect(appLauncherBackend('home')).toBeNull();
    } finally {
      setAppLauncherBackend(null);
    }
  });

  it('leaves random32 secrets to the backend', () => {
    const inputs = initialDeployInputs(app, {}, { backendGenerates: true });
    expect(inputs.env.MEDIA_SIGNING_KEY).toBe('');
    const filled = { ...inputs, env: { ...inputs.env, OIDC_ISSUER: 'i', OIDC_AUDIENCE: 'a', OIDC_JWKS_URL: 'j' }, binds: { library: '/srv' } };
    expect(validateDeployInputs(app, filled, { backendGenerates: true })).toEqual({});
    expect(validateDeployInputs(app, filled)).toHaveProperty('env:MEDIA_SIGNING_KEY');
  });
});
