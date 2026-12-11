import { applyTextScale, textScale } from '../stores/theme';

let installed = false;

function touchDistance(t1: Touch, t2: Touch): number {
  return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
}

/**
 * Intercepts two-finger pinch gestures on mobile/touchscreens so pinching scales
 * Voidable typography (`--void-font-size`) rather than optically zooming the page.
 */
export function installPinchTextZoom(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  let pinching = false;
  let startDist = 0;
  let startScale = 1;

  window.addEventListener(
    'touchstart',
    (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const dist = touchDistance(e.touches[0], e.touches[1]);
        if (dist > 10) {
          pinching = true;
          startDist = dist;
          startScale = textScale();
        }
      }
    },
    { passive: true },
  );

  window.addEventListener(
    'touchmove',
    (e: TouchEvent) => {
      if (pinching && e.touches.length === 2 && startDist > 0) {
        e.preventDefault();
        const dist = touchDistance(e.touches[0], e.touches[1]);
        const next = startScale * (dist / startDist);
        applyTextScale(next, false);
      }
    },
    { passive: false },
  );

  const endPinch = (e: TouchEvent) => {
    if (pinching && e.touches.length < 2) {
      pinching = false;
      startDist = 0;
      const snapped = Math.round(textScale() * 20) / 20;
      applyTextScale(snapped, true);
    }
  };

  window.addEventListener('touchend', endPinch, { passive: true });
  window.addEventListener('touchcancel', endPinch, { passive: true });
}
