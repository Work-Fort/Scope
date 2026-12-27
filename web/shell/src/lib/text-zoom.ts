import {
  TEXT_SCALE_STEP,
  applyTextScale,
  showTextScaleHud,
  snapTextScale,
  textScale,
} from '../stores/theme';

let installed = false;

const MIN_START_DIST_PX = 16;
const DEADZONE_PX = 20;
const STEP_PX = 28;
const RESIDUAL_GUARD_MS = 400;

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

/** Whether any element of an event path handles pinches itself, by its `touch-action`. */
function disablesPinchZoom(path: EventTarget[]): boolean {
  return path.some(
    (node) =>
      node instanceof Element && !allowsPinchZoom(getComputedStyle(node).getPropertyValue('touch-action')),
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

  const startedOnPinchTarget = (touch: Touch): boolean => {
    const path = startPaths.get(touch.identifier);
    // Another path under this identifier is from an earlier touch whose end never got here.
    return disablesPinchZoom(path?.includes(touch.target) ? path : pathFrom(touch.target));
  };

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

  window.addEventListener(
    'touchmove',
    (e: TouchEvent) => {
      if (e.defaultPrevented) return;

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
}
