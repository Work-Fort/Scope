import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdminApiError,
  deleteService,
  listAdminServices,
  probeService,
  registerService,
  updateService,
} from './admin-services';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('admin services client', () => {
  afterEach(() => vi.unstubAllGlobals());

  const stub = (res: Response) => {
    const f = vi.fn(async (..._args: unknown[]) => res);
    vi.stubGlobal('fetch', f);
    return f;
  };

  it('lists the fort services', async () => {
    const f = stub(json({ services: [{ id: 'svc_1', name: 'a', url: 'http://a' }] }));
    expect(await listAdminServices('my fort')).toEqual([{ id: 'svc_1', name: 'a', url: 'http://a' }]);
    expect(f.mock.calls[0][0]).toBe('/forts/my%20fort/api/admin/services');
  });

  it('probes with the given urls only', async () => {
    const f = stub(json({ probe_url: 'http://a/ui/health', connected: false, ui: false, status_code: 503, error: 'unhealthy' }));
    const r = await probeService('home', { url: 'http://a', probe_url: '', health_path: ' ' });
    expect(r.error).toBe('unhealthy');
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/forts/home/api/admin/services/probe');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ url: 'http://a' });
  });

  it('decodes the probed manifest with the shared contract', async () => {
    const probe = { probe_url: 'http://a/ui/health', connected: true, ui: true, status_code: 200 };
    stub(json({ ...probe, manifest: { name: 'wiki', admin_only: true, ws_paths: null, future: 1 } }));
    const { manifest, ...rest } = await probeService('home', { url: 'http://a' });
    expect(rest).toEqual(probe);
    expect(manifest).toMatchObject({ name: 'wiki', adminOnly: true, label: '', route: '', display: '' });
    expect(manifest?.version).toBeUndefined();

    // Without a readable manifest the probe result itself still stands.
    for (const bad of [undefined, null, 'x', { name: 5 }]) {
      stub(json({ ...probe, manifest: bad }));
      expect(await probeService('home', { url: 'http://a' })).toEqual(probe);
    }
  });

  it('registers and updates with ?wait=true', async () => {
    let f = stub(json({ id: 'svc_1', name: 'a', url: 'http://a' }, 201));
    await registerService('home', { name: 'a', url: 'http://a', label: '' });
    expect(f.mock.calls[0][0]).toBe('/forts/home/api/admin/services?wait=true');
    expect(JSON.parse((f.mock.calls[0][1] as RequestInit).body as string)).toEqual({ name: 'a', url: 'http://a' });

    f = stub(json({ id: 'svc_1', name: 'a', url: 'http://b' }));
    await updateService('home', 'svc_1', { name: 'a', url: 'http://b' });
    expect(f.mock.calls[0][0]).toBe('/forts/home/api/admin/services/svc_1?wait=true');
    expect((f.mock.calls[0][1] as RequestInit).method).toBe('PUT');
  });

  it('deletes by id', async () => {
    const f = stub(new Response(null, { status: 204 }));
    await deleteService('home', 'svc_1');
    expect(f.mock.calls[0][0]).toBe('/forts/home/api/admin/services/svc_1');
    expect((f.mock.calls[0][1] as RequestInit).method).toBe('DELETE');
  });

  it('raises Pylon errors with their message and flags 403', async () => {
    stub(json({ error: 'operator role required' }, 403));
    const err = await listAdminServices('home').catch((e) => e);
    expect(err).toBeInstanceOf(AdminApiError);
    expect(err.forbidden).toBe(true);
    expect(err.message).toBe('operator role required');

    stub(json({ error: 'service name already exists' }, 409));
    const conflict = await registerService('home', { name: 'a', url: 'http://a' }).catch((e) => e);
    expect(conflict.status).toBe(409);
    expect(conflict.forbidden).toBe(false);
    expect(conflict.message).toBe('service name already exists');
  });
});
