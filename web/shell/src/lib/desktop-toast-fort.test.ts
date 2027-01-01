// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { alertNewNotification } from './desktop-bridge';
import { loadForts, resetFortsForTests } from './forts';
import { enterNative, leaveNative } from './native.fixture';
import { setBellFort } from '../stores/notifications';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

afterEach(() => {
  leaveNative();
  resetFortsForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ['one fort', [{ name: 'a', label: 'Acme' }], '#ops'],
  ['several forts', [{ name: 'a', label: 'Acme' }, { name: 'b', label: 'B' }], 'Acme: #ops'],
])('a toast leads back to its fort, and names it when there are others (%s)', async (_, list, title) => {
  const shown: any[] = [];
  vi.spyOn(document, 'hasFocus').mockReturnValue(false); // a focused window shows no toast
  enterNative((command, args) => void (command === 'show_desktop_notification' && shown.push(args)));
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(list)));
  await loadForts();
  setBellFort('a');
  alertNewNotification({
    id: 1, service: 'sharkfin', title: '#ops', urgency: 'active', read: false,
    created_at: '2026-12-15T10:00:00Z', route: '/forts/other-name/chat?channel=ops',
  } as any);
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  expect(JSON.stringify(shown[0])).toContain(`"title":"${title}"`);
  expect(JSON.stringify(shown[0])).toContain('"/forts/a/chat?channel=ops"');
});
