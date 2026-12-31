// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import FortNoticeSettings, { FortNoticeSetup } from './fort-notices';
import { loadForts } from '../lib/forts';
import { explainReport, showsFortNotices } from '../lib/fort-notices';
import { FakeNotices, NOTICES_OFF, NOTICES_ON, TELEMETRY_OFF, TELEMETRY_ON, TELEMETRY_SENT } from '../lib/fort-notices.fixture';
import usageOff from '../../../../testdata/proto/pylon/v1/patch_telemetry_settings_request_off.json';
import usageOn from '../../../../testdata/proto/pylon/v1/patch_telemetry_settings_request_on.json';
import updatesOn from '../../../../testdata/proto/pylon/v1/patch_update_notices_request.json';
import updatesOff from '../../../../testdata/proto/pylon/v1/patch_update_notices_request_off.json';

type Switch = HTMLElement & { checked: boolean; disabled: boolean };

describe('fort notices', () => {
  let pylon: FakeNotices;
  /** Answers instead of Pylon when it returns something. */
  let refuse: (method: string, path: string) => Response | undefined;
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    pylon = new FakeNotices();
    refuse = () => undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      return refuse(method, url) ?? Response.json(pylon.answer(method, url, init.body as string));
    }));
  });
  afterEach(() => {
    dispose?.();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    delete window.WorkFortAndroid;
  });

  const mount = (ui: () => any) => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(ui, root);
  };
  const Settings = () => <FortNoticeSettings fort="my fort" />;
  const group = (name: string) => document.querySelector(`[data-fort-notice="${name}"]`)!;
  const toggle = (name: string) => group(name).querySelector('void-switch') as Switch;
  const press = (el: Switch, checked: boolean) => {
    el.checked = checked;
    el.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
  };
  type Dialog = HTMLElement & { open: boolean };
  const report = (name: string) => document.querySelector(`[data-report="${name}"]`) as Dialog | null;
  const json = (name: string) => report(name)!.querySelector('pre')!.textContent;
  const open = (name: string) => {
    const opener = document.querySelector(`[data-open-report="${name}"]`) as HTMLElement;
    // A link in a row's text, or a void-button, which isn't registered here.
    if (opener.localName === 'void-button') opener.dispatchEvent(new CustomEvent('void-click', { bubbles: true, detail: {} }));
    else opener.click();
    flush();
  };
  const ready = () => vi.waitFor(() => {
    expect(toggle('usage')).not.toBeNull();
    expect(toggle('updates')).not.toBeNull();
  });

  it('starts off, with an example that says so', async () => {
    mount(Settings);
    await ready();
    expect([toggle('updates').checked, toggle('usage').checked]).toEqual([false, false]);
    expect(report('preview')!.textContent).toContain('Example values. Nothing is sent while this is off.');
    expect(json('preview')).toBe(JSON.stringify(TELEMETRY_OFF.settings.preview, null, 2));
    expect(report('last-sent')).toBeNull();
    expect(pylon.patches).toEqual([]);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain('/forts/my%20fort/api/admin/telemetry');
  });

  it('turns on usage numbers alone, with the consent version, and shows the live report', async () => {
    mount(Settings);
    await ready();
    press(toggle('usage'), true);
    await vi.waitFor(() => expect(report('preview')!.textContent).toContain('Live preview of your next report.'));
    expect(pylon.patches).toEqual([{ path: '/forts/my%20fort/api/admin/telemetry', body: usageOn }]);
    expect(json('preview')).toBe(JSON.stringify(TELEMETRY_ON.settings.preview, null, 2));
    expect(document.querySelector('[data-usage="last"]')!.textContent).toBe('Nothing sent yet.');
    expect(document.querySelector('[data-usage="turning-off"]')).not.toBeNull();
    expect(toggle('updates').checked).toBe(false);

    await vi.waitFor(() => expect(toggle('usage').disabled).toBe(false));
    press(toggle('usage'), false);
    await vi.waitFor(() => expect(report('preview')!.textContent).toContain('Example values'));
    expect(pylon.patches[1]!.body).toEqual(usageOff);
    expect(document.querySelector('[data-usage="turning-off"]')).toBeNull();
  });

  it('turns on update checks alone, and shows what was found', async () => {
    mount(Settings);
    await ready();
    press(toggle('updates'), true);
    await vi.waitFor(() => expect(group('updates').textContent).toContain('Newest release: v1.0.1'));
    expect(pylon.patches).toEqual([
      { path: '/forts/my%20fort/api/admin/update-notices', body: updatesOn },
    ]);
    expect(group('updates').querySelector('a')!.getAttribute('href')).toBe('https://example.com/advisories/1');
    expect(toggle('usage').checked).toBe(false);
  });

  it('links a security notice only over https', async () => {
    pylon.notices = { settings: { ...NOTICES_ON.settings, security_advisory_url: 'javascript:alert(1)' } };
    mount(Settings);
    await ready();
    expect(group('updates').textContent).toContain('v1.0.1');
    expect(group('updates').querySelector('a')).toBeNull();
  });

  it('shows the last report as it was sent, also what this app doesn’t know', async () => {
    const last_sent_report = { ...TELEMETRY_SENT.settings.last_sent_report, connected_services: ['CANONICAL_SERVICE_NEW'], added: 1 };
    pylon.telemetry = { settings: { ...TELEMETRY_SENT.settings, last_sent_report } };
    mount(Settings);
    await ready();
    expect(document.querySelector('[data-usage="last"]')!.textContent).toMatch(/^Last sent .*202[67]/);
    open('last-sent');
    expect([report('last-sent')!.open, report('preview')!.open]).toEqual([true, false]);
    expect(json('last-sent')).toBe(JSON.stringify(last_sent_report, null, 2));
    expect(report('last-sent')!.querySelector('[data-field="added"]')!.textContent).toBe('added1');
  });

  it('keeps the report in a dialog, with its JSON closed each time', async () => {
    mount(Settings);
    await ready();
    const dialog = report('preview')!;
    const data = dialog.querySelector('void-collapsible') as Dialog;
    expect(dialog.open).toBe(false);
    open('preview');
    expect([dialog.open, Boolean(data.open)]).toEqual([true, false]);
    expect(dialog.querySelector('void-collapsible-trigger')!.textContent).toBe('Show me the data');
    // The lines come first.
    expect(dialog.querySelector('dl')!.compareDocumentPosition(data) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    data.open = true;
    dialog.dispatchEvent(new CustomEvent('void-close', { detail: { reason: 'escape' } }));
    flush();
    expect(dialog.open).toBe(false);
    open('preview');
    expect([dialog.open, data.open]).toEqual([true, false]);
  });

  it('says in plain words what each line means, and never shows a missing one as 0', async () => {
    pylon.telemetry = TELEMETRY_ON;
    mount(Settings);
    await ready();
    const value = (field: string) => document.querySelector(`[data-field="${field}"] dd`)!.textContent;
    expect(value('install_id')).toBe(TELEMETRY_ON.settings.preview.install_id);
    expect(value('connected_services')).toBe('Flow, Hive, Sharkfin');
    expect(['configured_agents', 'chat_people_sending', 'chat_agents_sending', 'flow_items_created', 'flow_items_worked_on', 'flow_step_changes'].map(value))
      .toEqual(['6 to 20', '1 to 5', '0', '6 to 20', '21 to 100', '101 or more']);
    // Every field of the report has a line.
    expect([...document.querySelectorAll('[data-field]')].map((el) => el.getAttribute('data-field')).sort())
      .toEqual(Object.keys(TELEMETRY_ON.settings.preview).sort());

    const sparse = Object.fromEntries(explainReport({ connected_services: ['CANONICAL_SERVICE_SUPPLY_DEPOT'], flow_items_created: 'FLOW_ACTIVITY_BUCKET_NEW' }).map((l) => [l.field, l.value]));
    expect(sparse).toMatchObject({
      configured_agents: 'Not available', connected_services: 'Supply Depot', flow_items_created: 'FLOW_ACTIVITY_BUCKET_NEW',
    });
  });

  it('only mentions a newer consent version, and can’t agree to it unseen', async () => {
    pylon.telemetry = { settings: { ...TELEMETRY_ON.settings, available_consent_version: 2 } };
    mount(Settings);
    await ready();
    expect(document.querySelector('[data-usage="outdated"]')!.textContent!.trim()).toBe('We\'ve added to this list. You\'re still sharing only what you agreed to.');
    expect(toggle('usage').disabled).toBe(false); // to turn it off
    dispose!();

    pylon.telemetry = { settings: { ...TELEMETRY_OFF.settings, available_consent_version: 2 } };
    mount(Settings);
    await vi.waitFor(() => expect(toggle('updates')).not.toBeNull());
    expect(toggle('usage')).toBeNull();
  });

  it('names both destinations, and promises nothing for whoever runs them', async () => {
    mount(Settings);
    await ready();
    const caption = (name: string) => group(name).querySelector('[data-void-type="caption"]')!.textContent;
    expect(caption('updates')).toBe('Checks https://releases.example.com:8443 for new releases. Sends no ID or usage data.');
    expect(caption('usage')).toBe('Sends basic counts to https://telemetry.example.com. No messages, names, or files.');
    expect(document.body.textContent).not.toMatch(/\b(us|we|publish|months|once a day)\b/i);
  });

  it.each([
    ['no destination', {}],
    ['no revision', { destination_origin: 'https://telemetry.example.com' }],
    ['no origin', { destination_revision: 'rev' }],
    ['plain HTTP', { destination_origin: 'http://telemetry.example.com', destination_revision: 'rev' }],
    ['more than an origin', { destination_origin: 'https://telemetry.example.com/x?key=1', destination_revision: 'rev' }],
  ])('can be turned off but isn’t offered with %s', async (_, to) => {
    const without = ({ destination_origin: _o, destination_revision: _r, ...rest }: Record<string, unknown>) => ({ settings: { ...rest, ...to } });
    pylon.telemetry = without(TELEMETRY_OFF.settings);
    pylon.notices = without(NOTICES_ON.settings);
    mount(Settings);
    await vi.waitFor(() => expect(toggle('updates')).not.toBeNull());
    expect(toggle('usage')).toBeNull();
    expect(group('updates').textContent).toContain('Checks for new releases.');
    pylon.answer = (method, path, body) => {
      pylon.patches.push({ path: `${method} ${path}`, body: JSON.parse(body!) });
      return without(NOTICES_OFF.settings);
    };
    press(toggle('updates'), false);
    // Turned off, it stays in sight but can't be turned on again.
    await vi.waitFor(() => expect([toggle('updates').checked, toggle('updates').disabled]).toEqual([false, true]));
    expect(pylon.patches).toEqual([{ path: 'PATCH /forts/my%20fort/api/admin/update-notices', body: updatesOff }]);
    pylon.answer = FakeNotices.prototype.answer;
    dispose!();

    // The setup doesn't ask what can't be answered with yes.
    pylon.notices = without(NOTICES_OFF.settings);
    const done = vi.fn();
    mount(() => <FortNoticeSetup fort="home" onDone={done} />);
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  });

  it('shows a changed destination and waits for another click', async () => {
    mount(Settings);
    await ready();
    refuse = (method) => {
      if (method !== 'PATCH') return undefined;
      pylon.telemetry = { settings: { ...TELEMETRY_OFF.settings, destination_origin: 'https://other.example', destination_revision: 'rev-t2' } };
      return Response.json({ error: 'destination changed' }, { status: 409 });
    };
    press(toggle('usage'), true);
    await vi.waitFor(() => expect(group('usage').textContent).toContain('to https://other.example. No'));
    expect(group('usage').textContent).toContain('The address changed in the meantime.');
    await vi.waitFor(() => expect([toggle('usage').checked, toggle('usage').disabled]).toEqual([false, false]));
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);

    refuse = () => undefined;
    press(toggle('usage'), true);
    await vi.waitFor(() => expect(pylon.patches).toHaveLength(1));
    expect(pylon.patches[0]!.body.expected_destination_revision).toBe('rev-t2');
  });

  it('goes back to what the fort has when a change fails', async () => {
    mount(Settings);
    await ready();
    refuse = (method) => (method === 'PATCH' ? Response.json({ error: 'disk full' }, { status: 500 }) : undefined);
    press(toggle('usage'), true);
    await vi.waitFor(() => expect(group('usage').textContent).toContain('Could not save: disk full'));
    await vi.waitFor(() => expect([toggle('usage').checked, toggle('usage').disabled]).toEqual([false, false]));
    expect(group('updates').textContent).not.toContain('Could not save');
  });

  it.each([401, 403, 404, 405, 502])('is absent when the fort answers %i', async (status) => {
    refuse = () => new Response('service not found: admin', { status });
    mount(Settings);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(document.querySelector('[data-fort-notice-settings]')).toBeNull();
  });

  it('shows one setting when the fort has only that one', async () => {
    refuse = (_, path) => (path.endsWith('/telemetry') ? new Response('', { status: 404 }) : undefined);
    mount(Settings);
    await vi.waitFor(() => expect(toggle('updates')).not.toBeNull());
    expect(toggle('usage')).toBeNull();
  });

  it('names the fort in the heading only when there are several', async () => {
    let list = [{ name: 'my fort', label: 'Home', local: false }];
    const heading = () => document.querySelector('[data-fort-notice-settings] h3')!.textContent;
    refuse = (_, path) => (path === '/api/forts' ? Response.json(list) : undefined);
    await loadForts();
    mount(Settings);
    await ready();
    expect(heading()).toBe('Updates & usage');
    list = [...list, { name: 'acme', label: 'Acme', local: false }];
    await loadForts();
    flush();
    expect(heading()).toBe('Updates & usage · Home');
    list = [];
    await loadForts();
  });

  it('asks in the setup with both off, and Continue changes nothing', async () => {
    const done = vi.fn();
    mount(() => <FortNoticeSetup fort="home" onDone={done} />);
    await ready();
    expect([toggle('updates').checked, toggle('usage').checked]).toEqual([false, false]);
    expect(done).not.toHaveBeenCalled();
    document.querySelector('void-button')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    expect(done).toHaveBeenCalledTimes(1);
    expect(pylon.patches).toEqual([]);
  });

  it.each([404, 500])('skips the setup question when the fort answers %i', async (status) => {
    refuse = () => new Response('', { status });
    const done = vi.fn();
    mount(() => <FortNoticeSetup fort="home" onDone={done} />);
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[data-fort-notice-setup]')).toBeNull();
  });

  it('is not for the phone app', () => {
    expect(showsFortNotices()).toBe(true);
    window.WorkFortAndroid = {} as never;
    expect(showsFortNotices()).toBe(false);
  });
});
