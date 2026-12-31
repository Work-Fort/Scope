import { createSignal, onCleanup, onSettled, Show, For, type Component } from 'solid-js';
import { useNavigate, useParams } from '@solidjs/router';
import { clearServiceBadges } from '../stores/service-badges';
import { fortServices, hostedServices } from '../lib/hosted-services';
import {
  isNotificationsSuppressed,
  notificationPrefs,
  notificationSuppressionReason,
  setNotificationsMuted,
  setQuietHours,
} from '../stores/notifications';
import {
  getMobileServiceCredentials,
  getMobileServiceStatus,
  getOidcSession,
  isAndroid,
  isNativeApp,
  oidcLogout,
  requestBatteryExemption,
  requestNotificationPermission,
  retryPushDisconnect,
  startAndroidNotifications,
  stopAndroidNotifications,
  type MobileServiceStatus,
  type OidcSessionView,
} from '../lib/mobile';
import { ANDROID_STATE_EVENT } from '../lib/android-host';
import { voidOn } from '../lib/void-events';

const ServiceStatus: Component = () => {
  const params = useParams<{ fort: string }>();
  const navigate = useNavigate();
  const hostedPath = () => `/forts/${params.fort}/apps?hosted=`;
  const hostedRunning = () => hostedServices().filter((s) => s.connected).length;
  const [mobileStatus, setMobileStatus] = createSignal<MobileServiceStatus | null>(null);
  const [oidcSession, setOidcSession] = createSignal<OidcSessionView | null>(null);

  async function refreshMobileState() {
    if (!isNativeApp()) return;
    setMobileStatus(getMobileServiceStatus());
    const session = await getOidcSession(params.fort).catch(() => null);
    setOidcSession(session);
  }

  onSettled(() => {
    void refreshMobileState();
  });

  // The bridge listens first, so it has the new state already.
  const showMobileStatus = () => setMobileStatus(getMobileServiceStatus());
  window.addEventListener(ANDROID_STATE_EVENT, showMobileStatus);
  onCleanup(() => window.removeEventListener(ANDROID_STATE_EVENT, showMobileStatus));

  async function handleRestartService() {
    const creds = await getMobileServiceCredentials(params.fort).catch(() => null);
    if (creds) {
      startAndroidNotifications(creds.server_url, creds.session_token, creds.fort_name);
      setTimeout(() => void refreshMobileState(), 400);
    }
  }

  async function handleSignOut() {
    clearServiceBadges();
    stopAndroidNotifications();
    await oidcLogout(params.fort).catch(() => {});
    window.location.reload();
  }

  return (
    <div class="service-status">
      <h2 class="service-status__title">Service Status</h2>
      <p class="service-status__subtitle">Fort: {params.fort}</p>
      <div style="overflow-x: auto;">
        <table class="service-status__table">
        <thead>
          <tr>
            <th>Service</th>
            <th>Status</th>
            <th>UI</th>
            <th>Protocol</th>
            <th>Route</th>
            <th>Display</th>
          </tr>
        </thead>
        <tbody>
          <For each={fortServices()}>
            {(svc) => (
              <tr>
                <td>
                  <strong>{svc.label}</strong>
                  <br />
                  <small class="service-status__name">{svc.name}</small>
                </td>
                <td>
                  <span class="service-status__indicator">
                    <void-status-dot status={svc.connected ? 'online' : 'offline'} />
                    {svc.connected ? 'Connected' : 'Disconnected'}
                  </span>
                </td>
                <td>
                  <span class="service-status__indicator">
                    <void-status-dot status={svc.ui ? 'online' : 'away'} />
                    {svc.ui ? 'Available' : 'No UI'}
                  </span>
                </td>
                <td>
                  <span class="service-status__indicator">
                    <void-status-dot status={svc.base_url?.startsWith('https://') ? 'online' : 'away'} />
                    {svc.base_url?.startsWith('https://') ? 'HTTPS' : 'HTTP'}
                  </span>
                </td>
                <td><code>{svc.route}</code></td>
                <td>{svc.display ?? 'nav'}</td>
              </tr>
            )}
          </For>
        </tbody>
        </table>
      </div>
      <Show when={hostedServices().length > 0}>
        <div class="service-status__hosted">
          <p class="service-status__subtitle" data-hosted-note>
            {hostedRunning()} of {hostedServices().length} hosted services running.{' '}
            <a href={hostedPath()} onClick={(e) => { e.preventDefault(); navigate(hostedPath()); }}>See them by project</a>
          </p>
          <void-progress
            prop:max={hostedServices().length}
            prop:value={hostedRunning()}
            aria-label="Hosted services running"
            data-hosted-progress
          />
        </div>
      </Show>

      <div style="margin-top: var(--void-space-xl); padding-top: var(--void-space-lg); border-top: 1px solid var(--void-color-border);">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: var(--void-space-sm); margin-bottom: var(--void-space-sm);">
          <h3 style="font-size: var(--void-text-lg); font-weight: var(--void-weight-semibold); margin: 0;">
            Notification Schedule &amp; Mute
          </h3>
          <void-badge color={isNotificationsSuppressed() ? 'warning' : 'success'}>
            {notificationSuppressionReason() === 'muted'
              ? 'Muted'
              : notificationSuppressionReason() === 'quiet_hours'
                ? 'Quiet hours active'
                : 'Active'}
          </void-badge>
        </div>
        <div class="notification-controls notification-controls--inline">
          <void-switch
            block
            size="sm"
            prop:checked={notificationPrefs().muted}
            ref={voidOn('void-switch', 'void-change', (e) => setNotificationsMuted(e.detail.checked))}
          >
            Mute all notifications
          </void-switch>
          <void-switch
            block
            size="sm"
            prop:checked={notificationPrefs().quietHoursEnabled}
            ref={voidOn('void-switch', 'void-change', (e) => setQuietHours(e.detail.checked))}
          >
            Quiet hours
          </void-switch>
          <Show when={notificationPrefs().quietHoursEnabled}>
            <div class="notification-controls__times">
              <label class="notification-controls__field">
                <span>From</span>
                <input
                  type="time"
                  class="notification-time-input"
                  value={notificationPrefs().quietStart}
                  onChange={(e) => setQuietHours(true, e.currentTarget.value, undefined)}
                />
              </label>
              <label class="notification-controls__field">
                <span>To</span>
                <input
                  type="time"
                  class="notification-time-input"
                  value={notificationPrefs().quietEnd}
                  onChange={(e) => setQuietHours(true, undefined, e.currentTarget.value)}
                />
              </label>
            </div>
          </Show>
        </div>
      </div>

      <Show when={isNativeApp()}>
        <div style="margin-top: var(--void-space-xl); padding-top: var(--void-space-lg); border-top: 1px solid var(--void-color-border);">
          <h3 style="font-size: var(--void-text-lg); font-weight: var(--void-weight-semibold); margin-bottom: var(--void-space-sm);">
            OIDC Session &amp; Mobile Notifications
          </h3>

          <Show when={oidcSession()}>
            {(sess) => (
              <div style="display: flex; flex-direction: column; gap: var(--void-space-xs); margin-bottom: var(--void-space-md); font-size: var(--void-text-sm);">
                <div>
                  <strong>Server:</strong> <code>{sess().server_url}</code>
                </div>
                <div>
                  <strong>OIDC Issuer:</strong> <code>{sess().issuer_url}</code>
                </div>
                <Show when={sess().identity?.username || sess().identity?.display_name}>
                  <div>
                    <strong>Identity:</strong> {sess().identity?.display_name ?? sess().identity?.username}
                    <Show when={sess().identity?.role}>
                      {' '}
                      <void-badge color="info">{sess().identity?.role}</void-badge>
                    </Show>
                  </div>
                </Show>
                <div>
                  <strong>Session:</strong>{' '}
                  <void-badge color={sess().has_session ? 'success' : 'warning'}>
                    {sess().has_session ? 'Active' : 'Signed out'}
                  </void-badge>
                </div>
              </div>
            )}
          </Show>

          <Show when={isAndroid() && mobileStatus()}>
            {(st) => (
              <div style="display: flex; flex-direction: column; gap: var(--void-space-sm); margin-bottom: var(--void-space-md); font-size: var(--void-text-sm);">
                <div style="display: flex; align-items: center; gap: var(--void-space-xs);">
                  <void-status-dot status={st().connected ? 'online' : st().running ? 'away' : 'offline'} />
                  <span>
                    Background service: {st().connected ? 'Connected' : st().running ? 'Reconnecting' : 'Stopped'}
                  </span>
                  <void-badge color="default">Cursor #{st().lastNotificationId}</void-badge>
                </div>
                <Show when={st().pushDisconnecting}>
                  <void-banner color="warning" data-push-disconnecting>
                    <void-banner-description>
                      Disconnecting push notifications is still pending. Will retry automatically.
                    </void-banner-description>
                    <void-banner-actions>
                      <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => retryPushDisconnect())}>
                        Retry now
                      </void-button>
                    </void-banner-actions>
                  </void-banner>
                </Show>
                <Show when={st().lastError}>
                  <void-banner color="warning">
                    <void-banner-description>{st().lastError}</void-banner-description>
                  </void-banner>
                </Show>
                <div style="display: flex; flex-wrap: wrap; gap: var(--void-space-sm); align-items: center;">
                  <void-badge color={st().notificationsGranted ? 'success' : 'warning'}>
                    {st().notificationsGranted ? 'Notifications allowed' : 'Notifications blocked'}
                  </void-badge>
                  <Show when={!st().notificationsGranted}>
                    <void-button size="sm" variant="filled" ref={voidOn('void-button', 'void-click', () => requestNotificationPermission())}>
                      Allow notifications
                    </void-button>
                  </Show>

                  <void-badge color={st().batteryOptimizationIgnored ? 'success' : 'warning'}>
                    {st().batteryOptimizationIgnored ? 'Battery unrestricted' : 'Battery optimized (Doze may delay)'}
                  </void-badge>
                  <Show when={!st().batteryOptimizationIgnored}>
                    <void-button size="sm" variant="filled" ref={voidOn('void-button', 'void-click', () => requestBatteryExemption())}>
                      Disable battery optimization
                    </void-button>
                  </Show>
                </div>
              </div>
            )}
          </Show>

          <div style="display: flex; flex-wrap: wrap; gap: var(--void-space-sm);">
            <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => void refreshMobileState())}>
              Refresh status
            </void-button>
            <Show when={isAndroid()}>
              <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => void handleRestartService())}>
                Reconnect background service
              </void-button>
            </Show>
            <void-button size="sm" color="error" variant="outline" ref={voidOn('void-button', 'void-click', () => void handleSignOut())}>
              Sign out
            </void-button>
          </div>
        </div>
      </Show>
    </div>
  );
};

export default ServiceStatus;
