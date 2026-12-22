// Android's hand-written frame parser (`NotificationProtocol.kt`) is tested against
// JSON samples written from the Proto types. This keeps them current: it writes the
// samples Proto does not ship and checks Proto's own ones against the installed
// `@workfort/proto`. Regenerate all of them with `mise run proto-samples`.
import { create, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import notification from '../../../../src-tauri/gen/android/app/src/test/resources/samples/common/v1/notification.json';
import dismissed from '../../../../src-tauri/gen/android/app/src/test/resources/samples/common/v1/notification_dismissed.json';
import minimal from '../../../../src-tauri/gen/android/app/src/test/resources/samples/common/v1/notification_minimal.json';
import { fromWireJson, NotificationDismissedSchema, NotificationSchema, toWireJson } from './wire';

const dir = '../../../../src-tauri/gen/android/app/src/test/resources/samples/common/v1';

function sample<S extends DescMessage>(schema: S, init: MessageInitShape<S>): string {
  return `${JSON.stringify(toWireJson(schema, create(schema, init)))}\n`;
}

describe('Android notification samples', () => {
  it('writes a notification with attachments', async () => {
    const json = sample(NotificationSchema, {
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
    await expect(json).toMatchFileSnapshot(`${dir}/notification_attachments.json`);
  });

  it('writes a dismiss frame with a channel UUID', async () => {
    const json = sample(NotificationDismissedSchema, {
      type: 'dismiss',
      channel: 'general',
      channelUuid: '3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b1c42',
      upToId: '9007199254740993',
    });
    await expect(json).toMatchFileSnapshot(`${dir}/notification_dismissed_uuid.json`);
  });

  it("matches the installed contract: Proto's own samples", () => {
    for (const json of [notification, minimal]) {
      expect(toWireJson(NotificationSchema, fromWireJson(NotificationSchema, json))).toEqual(json);
    }
    expect(toWireJson(NotificationDismissedSchema, fromWireJson(NotificationDismissedSchema, dismissed))).toEqual(dismissed);
  });
});
