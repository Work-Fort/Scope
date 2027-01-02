import { Show, For, type Component } from 'solid-js';
import {
  canMarkAllRead,
  notifications,
  unreadCount,
  markAllRead,
  markNotificationRead,
  notificationPanelOpen,
  toggleNotificationPanel,
  closeNotificationPanel,
  notificationPrefs,
  notificationSuppressionReason,
  isNotificationsSuppressed,
  setNotificationsMuted,
  setQuietHours,
  type ShellNotification,
} from '../stores/notifications';
import { services } from '../stores/services';
import { requestOpenSettings } from '../stores/settings-request';
import { closeSidebar } from '../stores/theme';
import { notificationRoute } from '../lib/deep-link';
import { formatHostDate, isSameHostDay } from '../lib/time-zone';
import { useOpenNotification } from '../lib/open-notification';
import { voidOn } from '../lib/void-events';
import AppIcon from './app-icon';
import ServiceIcon from './service-icon';

/** The time today, else the date; empty when the sender gave none that can be read. */
function when(createdAt: string): string {
  const at = new Date(createdAt);
  if (Number.isNaN(at.getTime())) return '';
  return formatHostDate(at, isSameHostDay(at, new Date())
    ? { hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric' });
}

/** What a notification says. Phrasing content only: it can be inside a button. */
const NotificationContent: Component<{ notification: ShellNotification }> = (props) => {
  const service = () => services().find((s) => s.name === props.notification.service);
  return (
    <>
      <span class="notification-item__icon">
        <Show when={props.notification.app} fallback={<ServiceIcon service={service() ?? {}} />}>
          {(app) => <AppIcon name={app().name} label={app().label} src={app().icon_url} size={32} />}
        </Show>
      </span>
      <span class="notification-item__text">
        <span class="notification-item__title">{props.notification.title}</span>
        <Show when={props.notification.body}>
          <span class="notification-item__body">{props.notification.body}</span>
        </Show>
        <span class="notification-item__meta">
          <Show when={props.notification.urgency === 'critical'}>
            <void-badge color="error">Critical</void-badge>
          </Show>
          <span>{service()?.label ?? props.notification.service}</span>
          <Show when={when(props.notification.created_at)}>
            {(time) => <time datetime={props.notification.created_at}>{time()}</time>}
          </Show>
        </span>
      </span>
    </>
  );
};

const NotificationBell: Component = () => {
  const handleClick = useOpenNotification();

  const handleOpen = () => {
    if (!notificationPanelOpen()) {
      toggleNotificationPanel();
    }
    closeSidebar();
  };

  const handleClose = (ev: Event) => {
    const detail = (ev as CustomEvent<{ reason?: string }>).detail;
    if (detail?.reason === 'blur' && document.activeElement?.closest('.notification-dropdown input')) {
      ev.preventDefault();
      return;
    }
    closeNotificationPanel();
  };

  const handleSettings = () => {
    closeNotificationPanel();
    requestOpenSettings('notifications');
  };

  const bellLabel = () => {
    const reason = notificationSuppressionReason();
    if (reason === 'muted') return 'Notifications (muted)';
    if (reason === 'quiet_hours') return 'Notifications (quiet hours)';
    return 'Notifications';
  };

  return (
    <void-popover
      side="bottom"
      align="end"
      prop:open={notificationPanelOpen()}
      ref={[
        voidOn('void-popover', 'void-open', handleOpen),
        voidOn('void-popover', 'void-close', handleClose),
      ]}
    >
      <void-popover-trigger>
        <void-button
          variant="ghost"
          class="notification-bell"
          aria-label={bellLabel()}
        >
          <Show
            when={isNotificationsSuppressed()}
            fallback={
              <svg class="notification-bell__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
            }
          >
            <svg class="notification-bell__icon notification-bell__icon--suppressed" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              <path d="M18.63 13A17.89 17.89 0 0 1 18 8" />
              <path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14" />
              <path d="M18 8a6 6 0 0 0-9.33-5" />
              <line x1="1" y1="1" x2="23" y2="23" />
            </svg>
          </Show>
          <Show when={unreadCount() > 0}>
            <span class="notification-badge">
              {unreadCount() > 99 ? '99+' : unreadCount()}
            </span>
          </Show>
        </void-button>
      </void-popover-trigger>

      <void-popover-content class="notification-dropdown">
        <div class="notification-panel">
        <div class="notification-dropdown__header">
          <span class="notification-dropdown__title">Notifications</span>
          <Show when={notificationSuppressionReason()}>
            {(reason) => (
              <void-badge color="warning">
                {reason() === 'muted' ? 'Muted' : 'Quiet hours'}
              </void-badge>
            )}
          </Show>
          <span class="notification-dropdown__actions">
            <Show when={canMarkAllRead()}>
              <void-button size="sm" variant="outline" data-action="mark-all-read" ref={voidOn('void-button', 'void-click', () => markAllRead())}>
                Mark all read
              </void-button>
            </Show>
            <void-button size="sm" variant="ghost" aria-label="Notification settings" data-action="notification-settings" ref={voidOn('void-button', 'void-click', handleSettings)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="4" y1="7" x2="20" y2="7" />
                <line x1="4" y1="17" x2="20" y2="17" />
                <circle cx="9" cy="7" r="2.5" fill="var(--void-float-surface)" />
                <circle cx="15" cy="17" r="2.5" fill="var(--void-float-surface)" />
              </svg>
            </void-button>
          </span>
        </div>
        <Show
          when={notifications().length > 0}
          fallback={<div class="notification-empty">No notifications</div>}
        >
          <ul class="notification-list" aria-label="Notifications">
            <For each={notifications().slice(0, 20)}>
              {(n) => (
                <li class={['notification-item', { 'notification-item--unread': !n.read }]} data-notification={n.id}>
                  <Show
                    when={notificationRoute(n)}
                    fallback={<div class="notification-item__main notification-item--static"><NotificationContent notification={n} /></div>}
                  >
                    <button type="button" class="notification-item__main notification-item--link" title="Open" onClick={() => handleClick(n)}>
                      <NotificationContent notification={n} />
                    </button>
                  </Show>
                  <Show when={!n.read}>
                    <void-button
                      size="sm"
                      variant="ghost"
                      class="notification-item__dismiss"
                      aria-label={`Dismiss ${n.title}`}
                      ref={voidOn('void-button', 'void-click', () => markNotificationRead(n.id))}
                    >
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
                        <line x1="4" y1="4" x2="12" y2="12" />
                        <line x1="12" y1="4" x2="4" y2="12" />
                      </svg>
                    </void-button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <div class="notification-controls">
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
      </void-popover-content>
    </void-popover>
  );
};

export default NotificationBell;
