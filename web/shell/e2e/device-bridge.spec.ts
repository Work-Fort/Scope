// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > General in the desktop shell, with the Tauri IPC mocked: a shared
 * phone that another program on this computer holds says so on its own row.
 *
 * Set `SCREENSHOT_DIR` to also save the row in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const BUSY =
  'Another program is using this phone (for example adb on this computer). Close it to share the phone.';

const STATUS = {
  enabled: true,
  connection: 'connected',
  error: null,
  local_listen: null,
  devices: [
    {
      local_id: 'usb:A',
      kind: 'adb',
      serial: 'A',
      label: 'Pixel 5',
      device_id: 'rdev_1',
      lease: { lease_id: 'l1', lessee: 'scope-lead' },
      streaming: false,
      last_error: BUSY,
      busy: true,
    },
    {
      local_id: 'usb:B',
      kind: 'adb',
      serial: 'B',
      label: 'Pixel 8',
      device_id: 'rdev_2',
      lease: null,
      streaming: false,
      last_error: null,
      busy: false,
    },
  ],
};

function mockDeviceBridge(status: typeof STATUS): void {
  const internals = (window as any).__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  internals.invoke = async (cmd: string, args: unknown) =>
    cmd === 'get_device_bridge_status' ? status : invoke(cmd, args);
}

async function openSettings(page: Page, scheme: 'light' | 'dark'): Promise<void> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'tauri');
  await h.install();
  await page.addInitScript(mockDeviceBridge, STATUS);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByText('Settings…').click();
}

test.use({ viewport: { width: 1280, height: 800 } });

for (const scheme of ['light', 'dark'] as const) {
  test(`a phone held by another program says so on its row (${scheme})`, async ({ page }) => {
    await openSettings(page, scheme);
    const row = page.locator('[data-device-bridge]');
    await row.scrollIntoViewIfNeeded();
    await expect(row.locator('[data-device-bridge-device="usb:A"]')).toHaveText('Pixel 5 — leased by scope-lead');
    await expect(row.locator('[data-device-bridge-error="usb:A"]')).toHaveText(BUSY);
    await expect(row.locator('[data-device-bridge-device="usb:B"]')).toHaveText('Pixel 8 — available');
    await expect(row.locator('[data-device-bridge-error="usb:B"]')).toHaveCount(0);

    const dir = process.env.SCREENSHOT_DIR;
    if (dir) {
      // Let the dialog's opening animation finish.
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${dir}/device-bridge-busy-${scheme}.png` });
    }
  });
}
