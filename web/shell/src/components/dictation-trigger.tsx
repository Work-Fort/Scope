import { Show, createEffect, createSignal, type Component } from 'solid-js';
import { activeEditableTarget, dictationState, toggleDictation } from '../lib/dictation';
import { hasNativeDictation } from '../lib/mobile';

interface FabCoords {
  top: number;
  left: number;
}

const FAB_SIZE = 40;
const EDGE_MARGIN = 8;
const TOP_CLEARANCE = 56;

const DictationTrigger: Component = () => {
  const [coords, setCoords] = createSignal<FabCoords | null>(null);
  let lastAnchor: HTMLElement | null = null;

  const resolveAnchor = (): HTMLElement | null => {
    const active = activeEditableTarget();
    if (active && active.isConnected) {
      lastAnchor = active;
      return active;
    }
    if (dictationState() !== 'idle' && lastAnchor && lastAnchor.isConnected) {
      return lastAnchor;
    }
    if (dictationState() === 'idle') {
      lastAnchor = null;
    }
    return null;
  };

  const updatePosition = () => {
    const target = resolveAnchor();
    if (!target) {
      setCoords(null);
      return;
    }
    const rect = target.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setCoords(null);
      return;
    }

    const vv = window.visualViewport;
    const vvLeft = vv?.offsetLeft ?? 0;
    const vvTop = vv?.offsetTop ?? 0;
    const vvW = vv?.width ?? window.innerWidth;
    const vvH = vv?.height ?? window.innerHeight;

    let top = rect.top - FAB_SIZE - EDGE_MARGIN;
    if (top < vvTop + TOP_CLEARANCE) {
      top = rect.bottom + EDGE_MARGIN;
    }
    top = Math.max(vvTop + TOP_CLEARANCE, Math.min(vvTop + vvH - FAB_SIZE - EDGE_MARGIN, top));

    let left = rect.right - FAB_SIZE;
    left = Math.max(vvLeft + EDGE_MARGIN, Math.min(vvLeft + vvW - FAB_SIZE - EDGE_MARGIN, left));

    setCoords({ top: Math.round(top), left: Math.round(left) });
  };

  createEffect(
    // Track reactive dependencies so position updates on focus and state transitions.
    () => [hasNativeDictation(), activeEditableTarget(), dictationState()] as const,
    ([native]) => {
      if (!native) return;

      let rafId = 0;
      const schedule = () => {
        if (rafId) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          updatePosition();
        });
      };

      updatePosition();
      window.addEventListener('resize', schedule);
      window.addEventListener('scroll', schedule, true);
      window.visualViewport?.addEventListener('resize', schedule);
      window.visualViewport?.addEventListener('scroll', schedule);

      return () => {
        if (rafId) window.cancelAnimationFrame(rafId);
        window.removeEventListener('resize', schedule);
        window.removeEventListener('scroll', schedule, true);
        window.visualViewport?.removeEventListener('resize', schedule);
        window.visualViewport?.removeEventListener('scroll', schedule);
      };
    },
  );

  const visible = () => hasNativeDictation() && coords() !== null;

  return (
    <Show when={visible()}>
      <button
        type="button"
        class={[
          'dictation-fab',
          {
            'dictation-fab--active': dictationState() === 'listening',
            'dictation-fab--busy':
              dictationState() === 'downloading' ||
              dictationState() === 'loading' ||
              dictationState() === 'transcribing',
          },
        ]}
        style={{
          top: `${coords()!.top}px`,
          left: `${coords()!.left}px`,
        }}
        aria-label={
          dictationState() === 'listening'
            ? 'Stop Whisper dictation'
            : 'Dictate with Whisper'
        }
        aria-pressed={dictationState() === 'listening' ? 'true' : 'false'}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => toggleDictation({ target: resolveAnchor() })}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
          <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
          <line x1="12" y1="19" x2="12" y2="22" />
        </svg>
      </button>
    </Show>
  );
};

export default DictationTrigger;
