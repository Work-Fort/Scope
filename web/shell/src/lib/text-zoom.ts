import {
  TEXT_SCALE_STEP,
  applyTextScale,
  showTextScaleHud,
  snapTextScale,
  textScale,
} from '../stores/theme';
import { isDesktopApp } from './mobile';

let installed = false;

const MIN_START_DIST_PX = 16;
const DEADZONE_PX = 20;
const STEP_PX = 28;
const RESIDUAL_GUARD_MS = 400;
/** Less than one notch of a mouse wheel in any engine: WebKitGTK's is the smallest, 54. */
const WHEEL_STEP_PX = 50;
/** A wheel turn is over, and its text size saved, after this much quiet. */
const WHEEL_QUIET_MS = 400;

/** The shell's top bar. A pinch that touches it must never zoom the viewport. */
const TOP_BAR = '.shell-nav, void-nav-bar';

function touchDistance(t1: Touch, t2: Touch): number {
  return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
}

/** Whether a computed `touch-action` value leaves pinch zoom to the page. */
function allowsPinchZoom(touchAction: string): boolean {
  const tokens = touchAction.split(/\s+/);
  if (tokens.includes('none')) return false;
  return tokens.includes('pinch-zoom') || !tokens.some((token) => token.startsWith('pan-'));
}

/** The parent in the rendered tree: through slots, and from a shadow root to its host. */
function renderedParent(node: Node): Node | null {
  return (node as Partial<Element>).assignedSlot ?? node.parentNode ?? (node as Partial<ShadowRoot>).host ?? null;
}

function pathFrom(target: EventTarget): EventTarget[] {
  const path: EventTarget[] = [];
  let node = target instanceof Node ? target : null;
  while (node) {
    path.push(node);
    node = renderedParent(node);
  }
  return path;
}

const isTopBar = (node: EventTarget): boolean => node instanceof Element && node.matches(TOP_BAR);

/**
 * Whether any element of an event path handles pinches itself, by its `touch-action`.
 * The top bar's own `touch-action` only keeps the browser from zooming.
 */
function disablesPinchZoom(path: EventTarget[]): boolean {
  return path.some(
    (node) =>
      node instanceof Element &&
      !isTopBar(node) &&
      !allowsPinchZoom(getComputedStyle(node).getPropertyValue('touch-action')),
  );
}

/**
 * Ctrl+wheel in the desktop app steps the text size, one step for a notch at most.
 * WebKitGTK has no zoom of its own for it and would scroll the page, in both
 * directions. In a browser the browser's own zoom does this. An element with its own
 * zoom prevents the event, and keeps it.
 */
function installWheelTextZoom(): void {
  let turned = 0;
  let quiet: number | undefined;

  window.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      if (!e.ctrlKey || e.defaultPrevented || !isDesktopApp()) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      if (turned * e.deltaY < 0) turned = 0;
      turned += e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : Math.sign(e.deltaY) * WHEEL_STEP_PX;
      if (Math.abs(turned) >= WHEEL_STEP_PX) {
        applyTextScale(snapTextScale(textScale() - Math.sign(turned) * TEXT_SCALE_STEP), false, true);
        turned = 0;
      }
      window.clearTimeout(quiet);
      quiet = window.setTimeout(() => {
        turned = 0;
        applyTextScale(textScale());
      }, WHEEL_QUIET_MS);
    },
    { passive: false },
  );
}

/**
 * Intercepts two-finger pinch gestures on mobile/touchscreens so pinching steps
 * Voidable typography (`--void-font-size`) in clean 5% detents rather than
 * optically zooming or causing continuous per-frame layout jitter.
 *
 * Leaves the pinch alone when its events are already `defaultPrevented`, or when
 * either finger starts inside an element whose `touch-action` disables pinch zoom
 * (an image viewer or canvas with its own zoom).
 *
 * On the top bar the browser's own zoom is always prevented, also for pinches that
 * don't step the text size, such as fingers that start close together.
 */
export function installPinchTextZoom(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  let pinching = false;
  let engaged = false;
  let startDist = 0;
  let lastStepDist = 0;
  let blockResidualTouch = false;
  let residualTimer: number | undefined;

  // Where each finger went down. A touch's own target, seen from the window, is only
  // the outermost shadow host, and `composedPath()` covers only the newest finger.
  const startPaths = new Map<number, EventTarget[]>();

  const startPath = (touch: Touch): EventTarget[] => {
    const path = startPaths.get(touch.identifier);
    // Another path under this identifier is from an earlier touch whose end never got here.
    return path?.includes(touch.target) ? path : pathFrom(touch.target);
  };
  const startedOnPinchTarget = (touch: Touch): boolean => disablesPinchZoom(startPath(touch));

  /** Two or more fingers of which one started on the top bar. One finger still taps and scrolls. */
  const pinchesTopBar = (e: TouchEvent): boolean =>
    e.touches.length >= 2 && Array.from(e.touches).some((touch) => startPath(touch).some(isTopBar));

  const clearResidualGuard = () => {
    blockResidualTouch = false;
    if (residualTimer !== undefined) {
      window.clearTimeout(residualTimer);
      residualTimer = undefined;
    }
  };

  window.addEventListener(
    'touchstart',
    (e: TouchEvent) => {
      const path = e.composedPath();
      for (const touch of Array.from(e.changedTouches)) {
        if (path.includes(touch.target)) startPaths.set(touch.identifier, path);
      }

      if (e.touches.length === 2) {
        if (e.defaultPrevented || Array.from(e.touches).some(startedOnPinchTarget)) {
          pinching = false;
          engaged = false;
          clearResidualGuard();
          return;
        }
        const dist = touchDistance(e.touches[0], e.touches[1]);
        if (dist >= MIN_START_DIST_PX) {
          pinching = true;
          engaged = false;
          startDist = dist;
          lastStepDist = dist;
          clearResidualGuard();
        }
      }
    },
    { passive: true },
  );

  // After the listener above, which leaves prevented touches alone. WebKit may start
  // to zoom before it hears about a prevented touchmove, so the touchstart is too.
  window.addEventListener(
    'touchstart',
    (e: TouchEvent) => {
      if (pinchesTopBar(e)) e.preventDefault();
    },
    { passive: false },
  );

  window.addEventListener(
    'touchmove',
    (e: TouchEvent) => {
      if (e.defaultPrevented) return;
      if (pinchesTopBar(e)) e.preventDefault();

      if (blockResidualTouch && e.touches.length === 1) {
        e.preventDefault();
        return;
      }

      if (pinching && e.touches.length === 2) {
        e.preventDefault();
        const dist = touchDistance(e.touches[0], e.touches[1]);

        if (!engaged) {
          const delta = dist - startDist;
          if (Math.abs(delta) < DEADZONE_PX) return;
          engaged = true;
          const next = snapTextScale(textScale() + Math.sign(delta) * TEXT_SCALE_STEP);
          applyTextScale(next, false, true);
          lastStepDist = dist;
          return;
        }

        const deltaFromLast = dist - lastStepDist;
        const steps = Math.trunc(deltaFromLast / STEP_PX);
        if (steps !== 0) {
          const next = snapTextScale(textScale() + steps * TEXT_SCALE_STEP);
          applyTextScale(next, false, true);
          lastStepDist += steps * STEP_PX;
        } else {
          showTextScaleHud(900);
        }
      }
    },
    { passive: false },
  );

  const endPinch = (e: TouchEvent) => {
    for (const touch of Array.from(e.changedTouches)) startPaths.delete(touch.identifier);

    if (pinching && e.touches.length < 2) {
      const wasEngaged = engaged;
      pinching = false;
      engaged = false;
      startDist = 0;
      lastStepDist = 0;

      if (wasEngaged) {
        applyTextScale(snapTextScale(textScale()), true, true);
        if (e.touches.length === 1) {
          blockResidualTouch = true;
          if (residualTimer !== undefined) {
            window.clearTimeout(residualTimer);
          }
          residualTimer = window.setTimeout(() => {
            residualTimer = undefined;
            blockResidualTouch = false;
          }, RESIDUAL_GUARD_MS);
        }
      }
    }

    if (e.touches.length === 0) {
      clearResidualGuard();
    }
  };

  window.addEventListener('touchend', endPinch, { passive: true });
  window.addEventListener('touchcancel', endPinch, { passive: true });

  installWheelTextZoom(); // before the listener below, which prevents the top bar's

  // Safari's own pinch events, and the ctrl+wheel that a touchpad pinch becomes elsewhere.
  const keepTopBarUnzoomed = (e: Event) => {
    if ((e.type !== 'wheel' || (e as WheelEvent).ctrlKey) && e.composedPath().some(isTopBar)) e.preventDefault();
  };
  for (const type of ['gesturestart', 'gesturechange', 'wheel']) {
    window.addEventListener(type, keepTopBarUnzoomed, { passive: false });
  }
}
