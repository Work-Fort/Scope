import { type Component, Show, For, onCleanup, createEffect, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import NavBar from './nav-bar';
import CriticalAlerts from './critical-alerts';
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
  hasBridge,
  readSidebarWidth,
  saveSidebarWidth,
  subscribeSidebarWidth,
} from '../lib/sidebar-width';

export interface SidebarMount {
  mount(el: HTMLElement): void;
  unmount(el: HTMLElement): void;
  /** Service name; keys the persisted sidebar width. */
  service?: string;
  /** Grey shapes, in place of a sidebar whose app still loads. */
  shapes?: Component;
}

const ShellLayout: Component<{
  sidebar?: SidebarMount;
  /** The fort still loads: the top bar has only what works without a session. */
  loading?: boolean;
  /** The page that loads has a sidebar: its button is in the top bar already. */
  sidebarComes?: boolean;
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

  // Desktop sidebar width, per service, from the `scope` preferences. Derived
  // synchronously from the service + a revision bumped on preference changes, so
  // <void-sidebar> gets the saved width on its very first render (no flash).
  const [prefsRev, setPrefsRev] = createSignal(0);
  const width = () => {
    prefsRev();
    return readSidebarWidth(props.sidebar?.service);
  };
  const [local, setLocal] = createSignal<{ service?: string; px: number } | undefined>();
  const shownWidth = () => {
    const l = local();
    const w = width();
    return l && l.service === props.sidebar?.service && !hasBridge() ? l.px : w;
  };
  const stopPrefs = subscribeSidebarWidth(() => setPrefsRev((n) => n + 1));
  const onResize = (e: { detail?: { width?: string } }) => {
    const px = saveSidebarWidth(props.sidebar?.service, e.detail?.width);
    // Bridge absent: the local revision still re-derives nothing, so keep the
    // dragged width via a local override.
    if (px !== undefined) setLocal({ service: props.sidebar?.service, px });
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
      <void-toast-container class="shell-banners" placement="top-center">
        <CriticalAlerts />
        <For each={sortedBanners()}>
          {(banner) => (
            <void-toast
              color={banner.variant}
              duration={0}
              close-on-right-click
              close-on-swipe
              close-on-two-finger-tap
              ref={voidOn('void-toast', 'void-close', () => dismissBanner(banner.key))}
            >
              <Show when={banner.details}>
                <void-toast-title>{banner.headline}</void-toast-title>
              </Show>
              <void-toast-description>{banner.details ?? banner.headline}</void-toast-description>
              <Show when={banner.actionLabel && banner.onAction}>
                <void-toast-actions>
                  <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => banner.onAction?.())}>
                    {banner.actionLabel}
                  </void-button>
                </void-toast-actions>
              </Show>
              <void-toast-close>
                <button type="button" aria-label="Dismiss">&times;</button>
              </void-toast-close>
            </void-toast>
          )}
        </For>
      </void-toast-container>
      <NavBar hasSidebar={Boolean(props.sidebar) || (props.loading && props.sidebarComes)} loading={props.loading} />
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
            const item = target.closest('button, a, [role="button"], [role="listitem"], [role="option"]');
            if (!item) return;
            const label = (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().toLowerCase();
            if (label === '+' || label.startsWith('new ') || label.startsWith('create ')) return;
            closeSidebar();
          }}
        >
          <void-sidebar
            class="shell-sidebar-frame"
            side={isMobile() && handedness() === 'left' ? 'end' : 'start'}
            resizable={!isMobile()}
            width={isMobile() ? undefined : `${shownWidth()}px`}
            min-width={`${SIDEBAR_MIN_WIDTH}px`}
            max-width={`${SIDEBAR_MAX_WIDTH}px`}
            ref={voidOn('void-sidebar', 'void-resize', onResize as never)}
          >
            <Show when={props.sidebar?.shapes} keyed>
              {(Shapes) => <div class="shell-sidebar-content"><Shapes /></div>}
            </Show>
            <div ref={sidebarRef} class="shell-sidebar-content" hidden={Boolean(props.sidebar?.shapes)} />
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
              close-on-right-click
              close-on-swipe
              close-on-two-finger-tap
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
