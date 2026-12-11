export interface OidcSessionView {
  fort_name: string;
  server_url: string;
  issuer_url: string;
  client_id: string;
  redirect_uri: string;
  has_session: boolean;
  expires_at?: string | null;
  identity?: {
    id?: string;
    username?: string;
    display_name?: string;
    type?: string;
    role?: string;
    groups?: string[];
  } | null;
  last_notification_id: number;
}

export interface MobileServiceCredentials {
  fort_name: string;
  server_url: string;
  session_token: string;
  last_notification_id: number;
}

export interface CompleteOidcResponse {
  fort_name: string;
  server_url: string;
  session_token: string;
  expires_at?: string | null;
  identity?: OidcSessionView['identity'];
  last_notification_id: number;
}

export interface MobileServiceStatus {
  isAndroid: boolean;
  running: boolean;
  connected: boolean;
  lastNotificationId: number;
  lastError: string | null;
  batteryOptimizationIgnored: boolean;
  notificationsGranted: boolean;
}

interface WorkFortAndroidBridge {
  openCustomTab(url: string): void;
  startNotificationService(serverUrl: string, sessionToken: string, fortName: string): void;
  stopNotificationService(): void;
  getServiceStatus(): string;
  requestBatteryOptimizationExemption(): void;
  requestNotificationPermission(): void;
  consumePendingCallbackUrl(): string;
  consumePendingRoute(): string;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    WorkFortAndroid?: WorkFortAndroidBridge;
  }
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

export function isAndroid(): boolean {
  return typeof window !== 'undefined' && Boolean(window.WorkFortAndroid);
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

export async function getOidcSession(fort: string): Promise<OidcSessionView | null> {
  if (!isTauri()) return null;
  return invokeTauri<OidcSessionView | null>('get_oidc_session', { fort });
}

export async function getMobileServiceCredentials(fort: string): Promise<MobileServiceCredentials | null> {
  if (!isTauri()) return null;
  return invokeTauri<MobileServiceCredentials | null>('get_mobile_service_credentials', { fort });
}

export async function startOidcLogin(params: {
  fort: string;
  server_url: string;
  issuer_url: string;
  client_id: string;
  redirect_uri: string;
}): Promise<{ auth_url: string; state: string }> {
  return invokeTauri('start_oidc_login', params);
}

export async function completeOidcCallback(
  fort: string,
  callbackUrl: string,
): Promise<CompleteOidcResponse> {
  return invokeTauri('complete_oidc_callback', { fort, callbackUrl });
}

export async function checkOidcSession(
  fort: string,
): Promise<{ authenticated: boolean; expires_at?: string | null; identity?: OidcSessionView['identity'] }> {
  if (!isTauri()) return { authenticated: false };
  return invokeTauri('check_oidc_session', { fort });
}

export async function oidcLogout(fort: string): Promise<void> {
  if (!isTauri()) return;
  await invokeTauri('oidc_logout', { fort });
}

export function openOidcUrl(url: string): void {
  if (window.WorkFortAndroid) {
    window.WorkFortAndroid.openCustomTab(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function startAndroidNotifications(serverUrl: string, sessionToken: string, fortName: string): void {
  window.WorkFortAndroid?.startNotificationService(serverUrl, sessionToken, fortName);
}

export function stopAndroidNotifications(): void {
  window.WorkFortAndroid?.stopNotificationService();
}

export function getMobileServiceStatus(): MobileServiceStatus | null {
  if (!window.WorkFortAndroid) return null;
  try {
    return JSON.parse(window.WorkFortAndroid.getServiceStatus()) as MobileServiceStatus;
  } catch {
    return null;
  }
}

export function requestBatteryExemption(): void {
  window.WorkFortAndroid?.requestBatteryOptimizationExemption();
}

export function requestNotificationPermission(): void {
  window.WorkFortAndroid?.requestNotificationPermission();
}

export function consumePendingCallbackUrl(): string {
  return window.WorkFortAndroid?.consumePendingCallbackUrl() ?? '';
}

export function consumePendingRoute(): string {
  return window.WorkFortAndroid?.consumePendingRoute() ?? '';
}
