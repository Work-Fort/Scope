// SPDX-License-Identifier: Apache-2.0
/** Pylon's answers, from Proto's own samples, and a stand-in that keeps the two settings. */
import noticesOn from '../../../../testdata/proto/pylon/v1/get_update_notices_response_advisory.json' with { type: 'json' };
import noticesOff from '../../../../testdata/proto/pylon/v1/get_update_notices_response_off.json' with { type: 'json' };
import telemetryOff from '../../../../testdata/proto/pylon/v1/get_telemetry_settings_response_off.json' with { type: 'json' };
import telemetrySent from '../../../../testdata/proto/pylon/v1/get_telemetry_settings_response_sent.json' with { type: 'json' };
import telemetryOn from '../../../../testdata/proto/pylon/v1/patch_telemetry_settings_response_on.json' with { type: 'json' };

export const TELEMETRY_OFF = telemetryOff;
export const TELEMETRY_ON = telemetryOn;
export const TELEMETRY_SENT = telemetrySent;
export const NOTICES_OFF = noticesOff;
export const NOTICES_ON = noticesOn;

/** The two settings as Pylon keeps them. `answer` returns null for another path. */
export class FakeNotices {
  telemetry: unknown = TELEMETRY_OFF;
  notices: unknown = NOTICES_OFF;
  patches: Array<{ path: string; body: any }> = [];

  answer(method: string, path: string, body?: string | null): unknown {
    const patch = method === 'PATCH' ? JSON.parse(body ?? '{}') : undefined;
    if (patch) this.patches.push({ path, body: patch });
    if (path.endsWith('/api/admin/telemetry')) {
      if (patch) this.telemetry = patch.enabled ? TELEMETRY_ON : TELEMETRY_OFF;
      return this.telemetry;
    }
    if (path.endsWith('/api/admin/update-notices')) {
      if (patch) this.notices = patch.update_notices_enabled ? NOTICES_ON : NOTICES_OFF;
      return this.notices;
    }
    return null;
  }
}
