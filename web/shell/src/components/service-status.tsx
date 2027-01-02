import { createSignal, onCleanup, onSettled, Show, For, type Component } from 'solid-js';
import { useNavigate, useParams } from '@solidjs/router';
import { clearServiceBadges } from '../stores/service-badges';
import { fortServices, hostedServices } from '../lib/hosted-services';
import { isUnencrypted, UNENCRYPTED_TITLE } from '../lib/unencrypted-fort';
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
  const anyUnencrypted = () => fortServices().some((s) => isUnencrypted(s.base_url ?? ''));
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
    if (!(await oidcLogout(params.fort).catch(() => true))) return;
    clearServiceBadges();
    stopAndroidNotifications();
    window.location.reload();
  }

  return (
    <div class="service-status">
      <void-page width="full">
        <void-page-head flush>
          <h1>Service Status</h1>
          <p>Fort: {params.fort}</p>
        </void-page-head>
        <Show when={anyUnencrypted()}>
          <void-alert color="warning" data-unencrypted-services>
            {/* The shell's own icon row, until Voidable gives `<void-alert color="warning">` a built-in icon (#workfort-design#473). */}
            <div class="service-status__warning">
              <svg class="service-status__warning-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              <div class="service-status__warning-text">
                <void-alert-title>{UNENCRYPTED_TITLE}</void-alert-title>
                <void-alert-description>Services marked HTTP are connected without encryption.</void-alert-description>
              </div>
            </div>
          </void-alert>
        </Show>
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
                    <void-state color={svc.connected ? 'success' : 'error'}>{svc.connected ? 'Connected' : 'Disconnected'}</void-state>
                  </td>
                  <td>
                    {/* `ui` only says that the service has one: it can't be opened while the service is away. */}
                    <void-state color={svc.ui && svc.connected ? 'success' : 'default'}>
                      {!svc.ui ? 'No UI' : svc.connected ? 'Available' : 'Unavailable'}
                    </void-state>
                  </td>
                  <td data-protocol>{svc.base_url?.startsWith('https://') ? 'HTTPS' : 'HTTP'}</td>
                  <td><code>{svc.route}</code></td>
                  <td>{svc.display ?? 'nav'}</td>
                </tr>
              )}
            </For>
          </tbody>
          </table>
        </div>
        <Show when={hostedServices().length > 0}>
          <p class="service-status__note" data-hosted-note>
            {hostedServices().filter((s) => s.connected).length} of {hostedServices().length} hosted services running.{' '}
            <a href={hostedPath()} onClick={(e) => { e.preventDefault(); navigate(hostedPath()); }}>See them by project</a>
          </p>
        </Show>

        <Show when={isNativeApp()}>
          <div style="padding-top: var(--void-space-lg); border-top: 1px solid var(--void-color-border);">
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
      </void-page>
    </div>
  );
};

export default ServiceStatus;
