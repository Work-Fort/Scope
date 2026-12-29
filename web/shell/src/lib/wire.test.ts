// Wire round-trip tests for the shared `@workfort/proto` contracts. The
// fixtures mirror go/scope's `internal/wire` tests and go/frontend's tests, so all
// three layers agree on every snake_case key.
import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import {
  decodeNotification,
  decodeNotificationDismissed,
  decodeServiceEntries,
  decodeServiceEntry,
  normalizeThemePayload,
  NotificationDismissedSchema,
  NotificationSchema,
  notificationSentAt,
  serviceEntryFromWire,
  serviceEntryToWire,
  ServiceListSchema,
  shellNotificationFromProto,
  stripNulls,
  ThemePayloadSchema,
  fromWireJson,
  toWireJson,
} from './wire';
import { toServiceInfos } from './api';

/** Recursively sorts object keys, so JSON compares independent of field order. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

const canonical = (value: unknown) => JSON.stringify(sortKeys(value));

/** Every key a wire object uses must be snake_case (no lowerCamelCase drift). */
function expectSnakeCaseKeys(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => expectSnakeCaseKeys(v, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      expect(k, `${path}.${k}`).toMatch(/^[a-z][a-z0-9_]*$/);
      // Struct payloads (metadata, knobs) hold user keys, not proto field names.
      if (k !== 'metadata' && k !== 'knobs') expectSnakeCaseKeys(v, `${path}.${k}`);
    }
  }
}

const fullEntry = {
  name: 'chat',
  label: 'Chat',
  route: '/chat',
  base_url: 'http://chat:8080',
  ui: true,
  connected: true,
  setup_mode: true,
  admin_only: true,
  display: 'menu',
  ws_paths: ['/ws', '/presence'],
  notification_path: '/notifications/subscribe',
  version: '1.2.3',
  ui_hash: 'abc123',
  commands_path: '/v1/commands',
  notification_sounds: { default: '/ui/sounds/default.wav', urgent: '/ui/sounds/urgent.wav' },
  capabilities: ['example'],
  capability_base_paths: { example: '/api/v1/example' },
  entity_prefixes: ['zz_', 'y2_'],
  icon: 'hexagon',
};

describe('workfort.pylon.v1.ServiceEntry', () => {
  it('round-trips a full entry with zero drift', () => {
    const entry = decodeServiceEntry(fullEntry);
    expect(entry.baseUrl).toBe('http://chat:8080');
    expect(entry.wsPaths).toEqual(['/ws', '/presence']);

    // BFF JSON towards the shell keeps every key and value.
    const wire = serviceEntryToWire(entry);
    expect(wire).toEqual(fullEntry);

    // Re-encoding through the shared contract gives the same wire JSON.
    const encoded = toWireJson(ServiceListSchema, create(ServiceListSchema, { services: [serviceEntryFromWire(wire)] }));
    expect(canonical(encoded)).toBe(canonical({ services: [fullEntry] }));
    expectSnakeCaseKeys(encoded);
  });

  it('keeps only valid entity prefixes and icon keys, and no prefixes of a hosted service', () => {
    const many = [...Array(40).keys()].map((i) => `p${i}_`);
    const [dirty, full, hosted, old] = decodeServiceEntries([
      { name: 'a', entity_prefixes: ['zz_', 'ZZ_', 'zz', '_', 'a_b_', '1a_', 'zz_', `${'x'.repeat(32)}_`], icon: '<svg/>' },
      { name: 'b', entity_prefixes: many, icon: 'https://evil.example/x.svg' },
      { name: 'c', project_id: 'prj_1', entity_prefixes: ['zz_'], icon: 'gauge' },
      { name: 'd', entity_prefixes: null },
    ]);
    expect(dirty.entity_prefixes).toEqual(['zz_']);
    expect(dirty).not.toHaveProperty('icon');
    expect(full.entity_prefixes).toEqual(many.slice(0, 32));
    expect(full).not.toHaveProperty('icon');
    expect(hosted).not.toHaveProperty('entity_prefixes');
    expect(hosted.icon).toBe('gauge');
    expect(old).not.toHaveProperty('entity_prefixes');
    expect(old).not.toHaveProperty('icon');
  });

  it('sanitizes notification_sounds (defense in depth)', () => {
    const [svc] = decodeServiceEntries([
      {
        name: 'flow',
        notification_sounds: { default: '/ui/d.wav', 'Bad Key': '/ui/b.wav', urgent: 'https://evil/u.wav' },
      },
    ]);
    expect(svc.notification_sounds).toEqual({ default: '/ui/d.wav' });
    const nine = Object.fromEntries([...Array(9).keys()].map((i) => [`k${i}`, `/ui/${i}.wav`]));
    const [many] = decodeServiceEntries([{ name: 'flow', notification_sounds: nine }]);
    expect(many.notification_sounds).toBeUndefined();
  });

  it('decodes ProtoJSON with omitted defaults and fills in the BFF defaults', () => {
    const [svc] = decodeServiceEntries([{ name: 'hive', base_url: 'http://hive' }]);
    expect(svc).toEqual({
      name: 'hive',
      label: '',
      route: '',
      base_url: 'http://hive',
      ui: false,
      connected: false,
      setup_mode: false,
      admin_only: false,
      display: 'nav',
      ws_paths: [],
    });

    // Encoding omits every default again (proto3 ProtoJSON), apart from `display`,
    // which scope-server also fills with "nav".
    expect(toWireJson(ServiceListSchema, create(ServiceListSchema, { services: [serviceEntryFromWire(svc)] }))).toEqual({
      services: [{ name: 'hive', base_url: 'http://hive', display: 'nav' }],
    });
  });

  it('tolerates legacy nulls and unknown fields', () => {
    const [svc] = decodeServiceEntries([
      {
        name: 'chat',
        base_url: 'http://chat',
        ui: true,
        connected: true,
        ws_paths: null,
        notification_path: null,
        commands_path: null,
        display: null,
        some_future_field: { x: 1 },
      },
    ]);
    expect(svc.ws_paths).toEqual([]);
    expect(svc).not.toHaveProperty('commands_path');
    expect(svc).not.toHaveProperty('notification_path');
    expect(svc).not.toHaveProperty('some_future_field');
    expect(svc.display).toBe('nav');
  });

  it('accepts lowerCamelCase keys but always emits snake_case', () => {
    const entry = decodeServiceEntry({ name: 'x', baseUrl: 'http://x', setupMode: true, uiHash: 'h' });
    const wire = toWireJson(ServiceListSchema, create(ServiceListSchema, { services: [entry] }));
    expect(wire).toEqual({ services: [{ name: 'x', base_url: 'http://x', setup_mode: true, ui_hash: 'h' }] });
  });

  it('treats a missing list as empty and skips malformed entries', () => {
    expect(decodeServiceEntries(undefined)).toEqual([]);
    expect(decodeServiceEntries(null)).toEqual([]);
    expect(decodeServiceEntries({ services: [] })).toEqual([]);
    const services = decodeServiceEntries([fullEntry, 'nope', { name: 'bad', ui: 'yes' }, { name: 'ok' }]);
    expect(services.map((s) => s.name)).toEqual(['chat', 'ok']);
  });

  it('keeps who listed a service, and skips one with a blank project', () => {
    const list = decodeServiceEntries([
      { name: 'a', from_pylon: true },
      { name: 'b', from_pylon: false },
      { name: 'c', from_pylon: 'true' },
      { name: 'd', from_pylon: true, project_id: 'prj_1' },
      { name: 'e', from_pylon: true, project_id: '' },
      { name: 'f', from_pylon: true, project_id: ' ' },
      { name: 'g', from_pylon: true, project_id: null },
    ]);
    expect(list.map((s) => [s.name, s.from_pylon, s.project_id])).toEqual([
      ['a', true, undefined],
      ['b', undefined, undefined],
      ['c', undefined, undefined],
      ['d', true, 'prj_1'],
      ['g', true, undefined],
    ]);
  });

  it('keeps the launch route of a hosted service only', () => {
    const list = decodeServiceEntries([
      { name: 'a', project_id: 'prj_1', route_id: 'rte_1' },
      { name: 'b', project_id: 'prj_1', route_id: ' ' },
      { name: 'c', project_id: 'prj_1' },
      { name: 'd', route_id: 'rte_2' },
    ]);
    expect(list.map((s) => s.route_id)).toEqual(['rte_1', undefined, undefined, undefined]);
    expect(serviceEntryFromWire(list[0]).routeId).toBe('rte_1');
  });

  it('adds the BFF `enabled` flag on top of the wire fields', () => {
    const infos = toServiceInfos(
      decodeServiceEntries([
        { name: 'a', ui: true },
        { name: 'b', connected: true },
        { name: 'c' },
      ]),
    );
    expect(infos.map((s) => [s.name, s.enabled])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false],
    ]);
  });
});

describe('workfort.common.v1.ThemePayload', () => {
  it('round-trips with zero drift', () => {
    const full = { knobs: { accent: '#ff0', radius: 4.5 }, skin: 'glass', theme: 'dark' };
    const t = fromWireJson(ThemePayloadSchema, full);
    expect(t.theme).toBe('dark');
    expect(canonical(toWireJson(ThemePayloadSchema, t))).toBe(canonical(full));
    expect(normalizeThemePayload(full)).toEqual(full);

    // JS numbers survive the Struct round trip unchanged (an integer stays 4).
    expect(normalizeThemePayload({ knobs: { radius: 4 } })).toEqual({ knobs: { radius: 4 } });

    expect(toWireJson(ThemePayloadSchema, fromWireJson(ThemePayloadSchema, {}))).toEqual({});
  });

  it('drops unknown keys and nulls, and passes undecodable bodies through', () => {
    expect(normalizeThemePayload({ theme: 'dune', extra: 1, skin: null })).toEqual({ theme: 'dune' });
    expect(normalizeThemePayload({ theme: 5 })).toEqual({ theme: 5 });
    expect(normalizeThemePayload([1, 2])).toEqual([1, 2]);
    expect(normalizeThemePayload(null)).toBeNull();
  });
});

describe('workfort.common.v1.Notification', () => {
  const frame = {
    id: 42,
    channel: 'general',
    channel_uuid: 'u-1',
    channel_type: 'public',
    from: 'kaz',
    from_type: 'user',
    title: 'Hi',
    body: 'there',
    urgency: 'active',
    route: '/chat',
    sent_at: '2026-12-17T10:00:00Z',
    metadata: { k: null },
  };

  it('decodes a Sharkfin frame and re-encodes it as snake_case ProtoJSON', () => {
    const n = decodeNotification(frame);
    expect(n.id).toBe('42');
    expect(n.channelUuid).toBe('u-1');
    expect(n.urgency).toBe('active');
    expect(notificationSentAt(n)?.toISOString()).toBe('2026-12-17T10:00:00.000Z');

    const wire = toWireJson(NotificationSchema, n);
    expect(canonical(wire)).toBe(canonical({ ...frame, id: '42' }));
    expectSnakeCaseKeys(wire);
  });

  it('drops an unparsable timestamp or non-object metadata rather than the frame', () => {
    const n = decodeNotification({ title: 't', sent_at: 'yesterday', metadata: 'x' });
    expect(n.sentAt).toBeUndefined();
    expect(n.metadata).toBeUndefined();
    expect(n.title).toBe('t');
  });

  it('carries a valid sound key onto the shell notification', () => {
    expect(shellNotificationFromProto(decodeNotification({ title: 't', sound: 'deploy' }), 'flow', 1).sound).toBe('deploy');
    expect(shellNotificationFromProto(decodeNotification({ title: 't', sound: '../x' }), 'flow', 1).sound).toBeUndefined();
  });

  it('maps onto the shell notification shape like scope-server stores it', () => {
    expect(shellNotificationFromProto(decodeNotification(frame), 'sharkfin', 7)).toEqual({
      id: 7,
      service: 'sharkfin',
      title: 'Hi',
      body: 'there',
      urgency: 'active',
      route: '/chat',
      source_id: 42,
      source_channel: 'general',
      source_channel_uuid: 'u-1',
      read: false,
      created_at: '2026-12-17T10:00:00.000Z',
    });

    const now = new Date('2026-12-17T11:00:00Z');
    expect(shellNotificationFromProto(decodeNotification({ title: 't', urgency: 'loud' }), 'hive', 1, now)).toEqual({
      id: 1,
      service: 'hive',
      title: 't',
      urgency: 'active',
      read: false,
      created_at: '2026-12-17T11:00:00.000Z',
    });
  });

  it('decodes dismiss frames (legacy numeric and common.v1 string ids)', () => {
    const d = decodeNotificationDismissed({ type: 'dismiss', channel: 'general', up_to_id: 7 });
    expect(d.type).toBe('dismiss');
    expect(d.upToId).toBe('7');
    expect(d.channelUuid).toBe('');
    expect(toWireJson(NotificationDismissedSchema, d)).toEqual({ type: 'dismiss', channel: 'general', up_to_id: '7' });

    const v1 = { type: 'dismiss', channel: 'general', channel_uuid: 'u-1', up_to_id: '9' };
    expect(toWireJson(NotificationDismissedSchema, decodeNotificationDismissed(v1))).toEqual(v1);
  });
});

describe('stripNulls', () => {
  it('drops null keys but keeps Struct values intact', () => {
    expect(stripNulls({ a: null, b: [{ c: null, d: 1 }], metadata: { k: null }, knobs: { x: null } })).toEqual({
      b: [{ d: 1 }],
      metadata: { k: null },
      knobs: { x: null },
    });
  });
});
