// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import {
  CeremonyErrorCode, CeremonyHandoffSchema, CeremonyOriginSchema, CeremonyRequestSchema, CeremonyState, toWireJson,
} from '@workfort/proto';
import { ceremonyInRoute } from './ceremony-route';
import { CeremonyRefusal, ceremonyUrl, decodeHandoff, errorText, getCeremony, hostsOf, launchCeremony } from './ceremony';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

const pin = { ceremonyOriginId: 'keys', ceremonyRegistrationRevision: 7n };
const request = (over: object = {}) => create(CeremonyRequestSchema, {
  state: CeremonyState.PENDING,
  binding: { requestId: 'cer_1', ...pin },
  handoff: { transactionId: 'cer_1', ...pin },
  ...over,
});
const origin = (over: object = {}) => create(CeremonyOriginSchema, {
  id: 'keys', origin: 'https://keys.fort.example', rpId: 'keys.fort.example', revision: 7n, ...over,
});
const shared = hostsOf(['https://scope.fort.example', 'http://flow.internal:8080', null, 'nonsense']);
const code = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return (e as CeremonyRefusal).code;
  }
  return 'opened';
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  leaveNative();
  delete (window as any).WorkFortAndroid;
});

describe('ceremonyUrl', () => {
  it('is the fixed path on the registered origin, with nothing added', () => {
    expect(ceremonyUrl(request(), [origin({ id: 'other' }), origin()], shared))
      .toBe('https://keys.fort.example/.well-known/workfort/ceremony/cer_1');
    expect(ceremonyUrl(request(), [origin({ origin: 'https://keys.fort.example:8443' })], shared))
      .toBe('https://keys.fort.example:8443/.well-known/workfort/ceremony/cer_1');
  });

  it('refuses a registration that is missing, changed or listed twice', () => {
    for (const list of [[], [origin({ id: 'other' })], [origin({ revision: 8n })], [origin({ revision: 6n })], [origin(), origin()]]) {
      expect(code(() => ceremonyUrl(request(), list, shared))).toBe('stale_registration');
    }
    const unset = { ceremonyOriginId: 'keys', ceremonyRegistrationRevision: 0n };
    const r = request({ binding: { requestId: 'cer_1', ...unset }, handoff: { transactionId: 'cer_1', ...unset } });
    expect(code(() => ceremonyUrl(r, [origin({ revision: 0n })], shared))).toBe('stale_registration');
  });

  it.each([
    ['plain http', { origin: 'http://keys.fort.example' }],
    ['a path', { origin: 'https://keys.fort.example/x' }],
    ['a trailing slash', { origin: 'https://keys.fort.example/' }],
    ['a query', { origin: 'https://keys.fort.example?x=1' }],
    ['a user name', { origin: 'https://scope@keys.fort.example' }],
    ['capitals', { origin: 'https://KEYS.fort.example' }],
    ['the default port', { origin: 'https://keys.fort.example:443' }],
    ['an IP address', { origin: 'https://10.0.0.1', rpId: '10.0.0.1' }],
    ['a bare host', { origin: 'https://localhost', rpId: 'localhost' }],
    ['another scheme', { origin: 'javascript:alert(1)' }],
    ['no origin', { origin: '' }],
    ['a parent domain as RP ID', { rpId: 'fort.example' }],
    ['another RP ID', { rpId: 'evil.example' }],
    ['no RP ID', { rpId: '' }],
    ['Scope’s own host', { origin: 'https://scope.fort.example', rpId: 'scope.fort.example' }],
    ['Scope’s own host on another port', { origin: 'https://scope.fort.example:9443', rpId: 'scope.fort.example' }],
  ])('refuses %s', (_, over) => {
    expect(code(() => ceremonyUrl(request(), [origin(over)], shared))).toBe('unsafe_origin');
  });

  it('refuses a handoff that differs from the binding or from what a page asked for', () => {
    const handoff = (over: object) => create(CeremonyHandoffSchema, { transactionId: 'cer_1', ...pin, ...over });
    for (const over of [{ transactionId: 'cer_2' }, { ceremonyOriginId: 'evil' }, { ceremonyRegistrationRevision: 8n }]) {
      expect(code(() => ceremonyUrl(request({ handoff: handoff(over) }), [origin()], shared))).toBe('mismatch');
      expect(code(() => ceremonyUrl(request(), [origin()], shared, handoff(over)))).toBe('mismatch');
    }
    const bad = request({ binding: { requestId: '../x', ...pin }, handoff: { transactionId: '../x', ...pin } });
    expect(code(() => ceremonyUrl(bad, [origin()], shared))).toBe('mismatch');
    expect(code(() => ceremonyUrl(request({ handoff: undefined }), [origin()], shared))).toBe('mismatch');
  });

  it('opens nothing once the request has left PENDING', () => {
    for (let state = CeremonyState.IN_PROGRESS; state <= CeremonyState.UNKNOWN_OUTCOME; state++) {
      expect(code(() => ceremonyUrl(request({ state }), [origin()], shared))).toBe('not_pending');
    }
  });
});

it('takes only a handoff, whatever else is with it', () => {
  const wire = { transaction_id: 'cer_1', ceremony_origin_id: 'keys', ceremony_registration_revision: '7' };
  expect(decodeHandoff(wire).ceremonyRegistrationRevision).toBe(7n);
  for (const bad of [null, 'cer_1', {}, { transaction_id: 'a/b' }, { transaction_id: 'a?b' }, { transaction_id: 'https://evil.example' }]) {
    expect(() => decodeHandoff(bad)).toThrow();
  }
});

it('finds a ceremony in a route', () => {
  expect(ceremonyInRoute('/ceremonies/cer_1')).toBe('cer_1');
  expect(ceremonyInRoute('/forts/home/ceremonies/cer_1/')).toBe('cer_1');
  for (const other of ['/ceremonies', '/ceremonies/a%2Fb', '/ceremonies/a/b', '/chat/ceremonies/x', '/ceremonies/x?state=ready']) {
    expect(ceremonyInRoute(other)).toBeNull();
  }
});

it('has a text for every code, and one for codes it doesn’t know', () => {
  const unknown = errorText(CeremonyErrorCode.UNSPECIFIED);
  const codes = Object.values(CeremonyErrorCode).filter((c): c is CeremonyErrorCode => typeof c === 'number' && c !== 0);
  expect(codes).toHaveLength(14);
  for (const c of codes) expect(errorText(c), CeremonyErrorCode[c]).not.toBe(unknown);
  expect(errorText(99 as CeremonyErrorCode)).toBe(unknown);
  // A cancellation can hide a wrong key: the text mustn't claim either.
  expect(errorText(CeremonyErrorCode.CANCELLED)).toMatch(/cancelled, ran out of time or/);
});

describe('launchCeremony', () => {
  const answers = (over: { request?: object; origins?: unknown; status?: number } = {}) => {
    const calls = vi.fn(async (url: string, _init?: RequestInit) =>
      url.endsWith('/ceremony-origins')
        ? Response.json(over.origins ?? { ceremony_origins: [toWireJson(CeremonyOriginSchema, origin())] }, { status: over.status ?? 200 })
        : Response.json(toWireJson(CeremonyRequestSchema, request(over.request))));
    vi.stubGlobal('fetch', calls);
    return calls;
  };
  const android = () => {
    enterNative(async () => null);
    const openCustomTab = vi.fn();
    (window as any).WorkFortAndroid = { openCustomTab };
    return openCustomTab;
  };
  const refusal = (p: Promise<void>) => p.then(() => 'opened', (e) => e.code);

  it('opens a Custom Tab on Android, after reading both again', async () => {
    const open = android();
    const calls = answers();
    await launchCeremony('my fort', 'cer_1', () => shared);
    await launchCeremony('my fort', 'cer_1', () => shared);
    expect(open.mock.calls).toEqual(Array(2).fill(['https://keys.fort.example/.well-known/workfort/ceremony/cer_1']));
    expect(calls.mock.calls.map(([url]) => url)).toEqual(Array(2).fill([
      '/forts/my%20fort/api/flow/v1/ceremonies/cer_1', '/forts/my%20fort/api/ceremony-origins',
    ]).flat());
    for (const [, init] of calls.mock.calls) expect(init?.cache).toBe('no-store');
  });

  it('opens the system browser from the desktop app', async () => {
    const invoke = vi.fn(async (_cmd: string, _args: unknown) => null);
    enterNative(invoke);
    answers();
    await launchCeremony('home', 'cer_1', () => shared);
    expect(invoke.mock.calls[0]!.slice(0, 2)).toEqual([
      'open_external_url', { url: 'https://keys.fort.example/.well-known/workfort/ceremony/cer_1' },
    ]);
  });

  it('opens nothing without a current registration', async () => {
    const open = android();
    answers({ origins: {} });
    expect(await refusal(launchCeremony('home', 'cer_1', () => shared))).toBe('stale_registration');
    answers({ status: 404 });
    expect(await refusal(launchCeremony('home', 'cer_1', () => shared))).toBe('not_served');
    answers({ status: 502 });
    expect(await refusal(launchCeremony('home', 'cer_1', () => shared))).toBe('unreachable');
    expect(open).not.toHaveBeenCalled();
  });

  it('refuses in a browser that says it has no PRF, and closes the tab', async () => {
    const tab = { opener: window, closed: false, close: vi.fn(), document: document.implementation.createHTMLDocument() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('PublicKeyCredential', { getClientCapabilities: async () => ({ 'extension:prf': false }) });
    const calls = answers();
    expect(await refusal(launchCeremony('home', 'cer_1', () => shared))).toBe('prf_unsupported');
    expect(tab.close).toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
  });
});

it('doesn’t take an answer about another ceremony', async () => {
  vi.stubGlobal('fetch', async () => Response.json(toWireJson(CeremonyRequestSchema, request())));
  await expect(getCeremony('home', 'cer_2')).rejects.toMatchObject({ code: 'unreadable' });
});
