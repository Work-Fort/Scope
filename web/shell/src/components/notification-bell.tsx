import { Show, For, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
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
import { closeSidebar } from '../stores/theme';
import { notificationRoute, openNotificationTarget } from '../lib/deep-link';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import { voidOn } from '../lib/void-events';

const NotificationBell: Component = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ fort: string }>();

  const handleClick = (n: ShellNotification) => {
    if (n.id) {
      markNotificationRead(n.id);
    }
    closeNotificationPanel();
    openNotificationTarget(n, params.fort, location.pathname, navigate, location.search);
  };

  const handleOpen = () => {
    if (!notificationPanelOpen()) {
      toggleNotificationPanel();
    }
    closeSidebar();
    markAllRead();
  };

  const handleClose = (ev: Event) => {
    const detail = (ev as CustomEvent<{ reason?: string }>).detail;
    if (detail?.reason === 'blur' && document.activeElement?.closest('.notification-dropdown input')) {
      ev.preventDefault();
      return;
    }
    closeNotificationPanel();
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
          class={['notification-bell', { 'notification-bell--suppressed': isNotificationsSuppressed() }]}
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
            <svg class="notification-bell__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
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
        <div class="notification-dropdown__header">
          <span>Notifications</span>
          <Show when={notificationSuppressionReason()}>
            {(reason) => (
              <void-badge color="warning">
                {reason() === 'muted' ? 'Muted' : 'Quiet hours'}
              </void-badge>
            )}
          </Show>
        </div>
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
        <Show
          when={notifications().length > 0}
          fallback={<div class="notification-empty">No notifications</div>}
        >
          <For each={notifications().slice(0, 20)}>
            {(n) => {
              const content = (): JSX.Element => (
                <>
                  <div class="notification-item__title">{n.title}</div>
                  <Show when={n.body}>
                    <div class="notification-item__body">{n.body}</div>
                  </Show>
                  <div class="notification-item__meta">{n.service}</div>
                </>
              );
              return (
                <Show
                  when={notificationRoute(n)}
                  fallback={
                    <div
                      class={[
                        'notification-item notification-item--static',
                        { 'notification-item--unread': !n.read },
                      ]}
                    >
                      {content()}
                    </div>
                  }
                >
                  <button
                    type="button"
                    class={[
                      'notification-item notification-item--link',
                      { 'notification-item--unread': !n.read },
                    ]}
                    title="Open"
                    onClick={() => handleClick(n)}
                  >
                    {content()}
                  </button>
                </Show>
              );
            }}
          </For>
        </Show>
      </void-popover-content>
    </void-popover>
  );
};

export default NotificationBell;
