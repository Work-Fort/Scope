// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { ANDROID_SUDO_CHANGED_EVENT } from '../sudo/api';

const banners = vi.hoisted(() => ({ addBanner: vi.fn(), removeBanner: vi.fn(), isBannerDismissed: () => false }));
vi.mock('./banners', () => banners);

afterEach(() => {
  delete (window as any).WorkFortAndroid;
});

it('on Android the number comes from the app, and Show opens its own window', async () => {
  let open = 1;
  const openSudoApprovals = vi.fn();
  (window as any).WorkFortAndroid = {
    getSudoSummary: () => JSON.stringify({ open, notices: 0 }),
    openSudoApprovals,
  };
  const { canSignSudoRequests, showSudoWindow, startSudoRequests } = await import('./sudo-requests');
  startSudoRequests();
  expect(banners.addBanner.mock.calls[0][2]).toBe('1 sudo request is waiting');
  open = 3;
  window.dispatchEvent(new CustomEvent(ANDROID_SUDO_CHANGED_EVENT));
  expect(banners.addBanner.mock.calls[1][2]).toBe('3 sudo requests are waiting');
  banners.addBanner.mock.calls[1][5].onAction();
  expect(openSudoApprovals).toHaveBeenLastCalledWith('list');
  showSudoWindow('device');
  expect(openSudoApprovals).toHaveBeenLastCalledWith('device');
  expect(await canSignSudoRequests()).toBe(true);
});
