import { type Component, Show, For, onCleanup, createEffect } from 'solid-js';
import { createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import NavBar from './nav-bar';
import { sortedBanners, dismissBanner } from '../stores/banners';
import { toasts, dismissToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import { sidebarOpen, closeSidebar, handedness, textScale, textScaleHudVisible } from '../stores/theme';
import { createSyncSignal } from '../lib/sync-signal';
import {
  MOBILE_SIDEBAR_QUERY,
  createShellBack,
  sidebarSwipe,
  watchMediaQuery,
} from '../lib/mobile-back';
import {
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  readSidebarWidth,
  saveSidebarWidth,
  subscribeSidebarWidth,
} from '../lib/sidebar-width';

export interface SidebarMount {
  mount(el: HTMLElement): void;
  unmount(el: HTMLElement): void;
  /** Service name; keys the persisted sidebar width. */
  service?: string;
}

const ShellLayout: Component<{
  sidebar?: SidebarMount;
  children: JSX.Element;
}> = (props) => {
  let sidebarRef!: HTMLDivElement;

  let prevSidebar: SidebarMount | undefined;
  createEffect(
    () => props.sidebar,
    (sb) => {
      if (prevSidebar && prevSidebar !== sb && sidebarRef) {
        prevSidebar.unmount(sidebarRef);
      }
      if (sb && sidebarRef && sb !== prevSidebar) {
        sb.mount(sidebarRef);
      }
      prevSidebar = sb;
    },
  );

  // Phone-sized viewport: the sidebar is an overlay (global.css), so Back and
  // a swipe close it. Never on the docked desktop sidebar.
  const media = watchMediaQuery(MOBILE_SIDEBAR_QUERY, (mobile) => setIsMobile(mobile));
  const [isMobile, setIsMobile] = createSyncSignal(media.matches);
  const sidebarOverlayOpen = () => Boolean(props.sidebar) && isMobile() && sidebarOpen();

  const back = createShellBack({ closeSidebar });
  createEffect(sidebarOverlayOpen, (open) => back.setSidebarOpen(open));

  // Desktop sidebar width, per service, from the `scope` preferences (sync read: no flash).
  const service = () => props.sidebar?.service;
  const [width, setWidth] = createSignal(readSidebarWidth(service()));
  createEffect(service, (svc) => {
    setWidth(readSidebarWidth(svc));
  });
  const stopPrefs = subscribeSidebarWidth(() => setWidth(readSidebarWidth(service())));
  const onResize = (e: Event) => {
    const px = saveSidebarWidth(service(), (e as CustomEvent<{ width?: string }>).detail?.width);
    if (px !== undefined) setWidth(px);
  };

  onCleanup(() => {
    stopPrefs();
    media.dispose();
    back.dispose();
  });

  onCleanup(() => {
    if (prevSidebar && sidebarRef) {
      prevSidebar.unmount(sidebarRef);
      prevSidebar = undefined;
    }
  });

  return (
    <div
      class={['shell-layout', { 'shell-layout--no-sidebar': !props.sidebar }]}
    >
      <div class="shell-banners">
        <For each={sortedBanners()}>
          {(banner) => (
            <void-banner
              class={{ 'shell-banner--no-title': !banner.details }}
              color={banner.variant}
              ref={voidOn('void-banner', 'void-close', () => dismissBanner(banner.key))}
            >
              <Show when={banner.details}>
                <void-banner-title>{banner.headline}</void-banner-title>
              </Show>
              <void-banner-description>
                {banner.details ?? banner.headline}
              </void-banner-description>
              <Show when={banner.actionLabel && banner.onAction}>
                <void-banner-actions>
                  <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => banner.onAction?.())}>
                    {banner.actionLabel}
                  </void-button>
                </void-banner-actions>
              </Show>
              <void-banner-close>
                <button type="button" aria-label="Dismiss">&times;</button>
              </void-banner-close>
            </void-banner>
          )}
        </For>
      </div>
      <NavBar hasSidebar={Boolean(props.sidebar)} />
      <Show when={props.sidebar}>
        <aside
          ref={sidebarSwipe({
            handedness,
            enabled: sidebarOverlayOpen,
            onDismiss: closeSidebar,
          })}
          class={[
            'shell-sidebar',
            {
              'shell-sidebar--open': sidebarOpen(),
              'shell-sidebar--left': handedness() === 'right',
              'shell-sidebar--right': handedness() === 'left',
            },
          ]}
          onClick={(e) => {
            if (!sidebarOpen()) return;
            const target = e.target as HTMLElement | null;
            if (!target || target.closest('input, textarea, [role="dialog"]')) return;
            const item = target.closest('button, a, [role="listitem"], [role="option"]');
            if (!item) return;
            const label = (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().toLowerCase();
            if (label === '+' || label.startsWith('new ') || label.startsWith('create ')) return;
            closeSidebar();
          }}
        >
          <void-sidebar
            class="shell-sidebar-frame"
            resizable={!isMobile()}
            width={isMobile() ? undefined : `${width()}px`}
            min-width={`${SIDEBAR_MIN_WIDTH}px`}
            max-width={`${SIDEBAR_MAX_WIDTH}px`}
            ref={(el: HTMLElement) => el.addEventListener('void-resize', onResize)}
          >
            <div ref={sidebarRef} class="shell-sidebar-content" />
            <Show when={!isMobile()}>
              <void-sidebar-separator />
            </Show>
          </void-sidebar>
        </aside>
        <Show when={sidebarOpen()}>
          <div class="shell-sidebar-backdrop" onClick={() => closeSidebar()} />
        </Show>
      </Show>
      <main class="shell-content">
        {props.children}
      </main>
      <Show when={textScaleHudVisible()}>
        <div class="text-scale-hud" role="status" aria-live="polite">
          Text zoom {Math.round(textScale() * 100)}%
        </div>
      </Show>
      <void-toast-container placement="top-right">
        <For each={toasts()}>
          {(toast) => (
            <void-toast
              color={toast.variant}
              duration={toast.sticky ? 0 : toast.duration}
              ref={voidOn('void-toast', 'void-close', () => dismissToast(toast.id))}
            >
              <void-toast-description>{toast.message}</void-toast-description>
              <void-toast-close>
                <button type="button" aria-label="Dismiss">&times;</button>
              </void-toast-close>
            </void-toast>
          )}
        </For>
      </void-toast-container>
    </div>
  );
};

export default ShellLayout;
