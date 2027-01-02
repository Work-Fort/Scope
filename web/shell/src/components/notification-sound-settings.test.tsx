import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { crowdedLines, plainWordButtons } from '../lib/settings-rules.fixture';
import NotificationSoundSettings, { notifyingApps, previewKey, shownMode } from './notification-sound-settings';
import { handleShellWsMessage } from '../stores/services';
import { appSoundMode, clearSoundCache, setAppSoundMode } from '../lib/notification-sounds';
import { toasts } from '../stores/toasts';
import type { ServiceInfo } from '../lib/api';

type Control = HTMLElement & { value: unknown; disabled?: boolean };

const svc = (over: Partial<ServiceInfo>): ServiceInfo => ({
  name: 'x',
  label: 'X',
  route: '/x',
  ui: true,
  connected: true,
  enabled: true,
  ...over,
});

describe('notifyingApps / shownMode', () => {
  it('lists enabled apps that stream notifications or declare sounds, by label', () => {
    const list = [
      svc({ name: 'gamma', label: 'Gamma', notification_path: '/notifications/subscribe' }),
      svc({ name: 'alpha', label: 'Alpha', notification_sounds: { default: '/ui/d.wav' } }),
      svc({ name: 'beta', label: 'Beta' }),
      svc({ name: 'off', label: 'Off', enabled: false, notification_path: '/n' }),
    ];
    expect(notifyingApps(list).map((s) => s.name)).toEqual(['alpha', 'gamma']);
  });

  it('shows the system sound for apps without their own', () => {
    expect(shownMode('app', false)).toBe('system');
    expect(shownMode('app', true)).toBe('app');
    expect(shownMode('muted', false)).toBe('muted');
  });

  it('previews default, else urgent, else the first declared sound', () => {
    expect(previewKey(svc({ notification_sounds: { urgent: '/ui/u.wav', default: '/ui/d.wav' } }))).toBe('default');
    expect(previewKey(svc({ notification_sounds: { mention: '/ui/m.wav', urgent: '/ui/u.wav' } }))).toBe('urgent');
    expect(previewKey(svc({ notification_sounds: { mention: '/ui/m.wav' } }))).toBe('mention');
    expect(previewKey(svc({}))).toBeUndefined();
  });
});

describe('NotificationSoundSettings', () => {
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    savedSettings.clear();
    setAppSoundMode('alpha', 'app');
    setAppSoundMode('gamma', 'app');
    clearSoundCache();
    handleShellWsMessage('home', {
      type: 'services_changed',
      data: [
        { name: 'alpha', label: 'Alpha', connected: true, ui: true, notification_sounds: { default: '/ui/d.wav' } },
        { name: 'gamma', label: 'Gamma', connected: true, ui: true, notification_path: '/notifications/subscribe' },
      ],
    });
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <NotificationSoundSettings />, root);
    flush();
  });

  afterEach(() => {
    dispose?.();
    document.body.innerHTML = '';
    handleShellWsMessage('home', { type: 'services_changed', data: [] });
  });

  const control = (label: string) =>
    document.querySelector(`void-segmented-control[aria-label="${label} notification sound"]`) as Control;
  const previewButton = (label: string) =>
    document.querySelector(`void-button[aria-label="Preview ${label} sound"]`) as Control;

  it('uses a segmented control with App sound / System default / Muted per app', () => {
    const alpha = control('Alpha');
    expect(alpha.value).toBe('app');
    expect([...alpha.children].map((c) => [c.getAttribute('value'), c.textContent?.trim()])).toEqual([
      ['app', 'App sound'],
      ['system', 'System default'],
      ['muted', 'Muted'],
    ]);
    // Gamma declares no sound: it shows the system sound and App sound is unavailable.
    const gamma = control('Gamma');
    expect(gamma.value).toBe('system');
    expect((gamma.children[0] as Control).disabled).toBe(true);
    expect(previewButton('Gamma').disabled).toBe(true);
    expect(previewButton('Alpha').disabled).toBe(false);
  });

  it('borders every button with a word, and keeps a line at four controls or fewer', () => {
    expect(document.querySelector('void-button')).not.toBeNull();
    expect(plainWordButtons(document)).toEqual([]);
    expect(crowdedLines(document)).toEqual([]);
  });

  it('persists a change immediately', () => {
    const alpha = control('Alpha');
    alpha.value = 'muted';
    alpha.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value: 'muted' } }));
    flush();
    expect(appSoundMode('alpha')).toBe('muted');
    expect(JSON.parse(savedSettings.getItem('wf-notification-sounds')!)).toEqual({ alpha: 'muted' });
    expect(previewButton('Alpha').disabled).toBe(true);
  });

  it('warns when the preview cannot play', async () => {
    window.fetch = vi.fn(async () => new Response('', { status: 404 })) as unknown as typeof fetch;
    previewButton('Alpha').dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(toasts().some((t) => t.message.includes('Alpha'))).toBe(true));
  });
});
