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

/**
 * Intercepts two-finger pinch gestures on mobile/touchscreens so pinching steps
 * Voidable typography (`--void-font-size`) in clean 5% detents rather than
 * optically zooming or causing continuous per-frame layout jitter.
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
      if (e.touches.length === 2) {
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
