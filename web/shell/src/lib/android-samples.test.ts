// Android's hand-written frame parser (`NotificationProtocol.kt`) is tested against
// JSON samples written from the Proto types. This keeps them current: it writes the
// samples Proto does not ship and checks Proto's own ones against the installed
// `@workfort/proto`. Regenerate all of them with `mise run proto-samples`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { create, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { fromWireJson, NotificationDismissedSchema, NotificationSchema, toWireJson } from './wire';

const dir = resolve(
  import.meta.dirname,
  '../../../../src-tauri/gen/android/app/src/test/resources/samples/common/v1',
);
const read = (name: string) => JSON.parse(readFileSync(resolve(dir, name), 'utf8'));

function checkSample<S extends DescMessage>(name: string, schema: S, init: MessageInitShape<S>): void {
  const json = toWireJson(schema, create(schema, init));
  if (process.env.UPDATE_SAMPLES) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, name), `${JSON.stringify(json)}\n`);
  }
  expect(read(name)).toEqual(json);
}

describe('Android notification samples', () => {
  it('writes a notification with attachments', () => {
    checkSample('notification_attachments.json', NotificationSchema, {
      id: '9007199254740993',
      channel: 'general',
      channelUuid: '3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b1c42',
      channelType: 'public',
      from: 'kaz',
      fromType: 'user',
      title: '#general: kaz',
      body: 'two files',
      urgency: 'passive',
      route: '/chat?channel=general&seq=12',
      sentAt: timestampFromDate(new Date('2026-12-17T08:30:00Z')),
      metadata: { seq: 12, attachments: [{ name: 'a.png' }, { name: 'b.pdf' }] },
    });
  });

  it('writes a dismiss frame with a channel UUID', () => {
    checkSample('notification_dismissed_uuid.json', NotificationDismissedSchema, {
      type: 'dismiss',
      channel: 'general',
      channelUuid: '3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b1c42',
      upToId: '9007199254740993',
    });
  });

  it.each([
    ['notification.json', NotificationSchema],
    ['notification_minimal.json', NotificationSchema],
    ['notification_dismissed.json', NotificationDismissedSchema],
  ] as const)("matches the installed contract: Proto's %s", (name, schema: DescMessage) => {
    const sample = read(name);
    expect(toWireJson(schema, fromWireJson(schema, sample))).toEqual(sample);
  });
});
