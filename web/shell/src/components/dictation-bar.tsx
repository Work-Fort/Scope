import { Show, type Component } from 'solid-js';
import {
  cancelDictation,
  dictationElapsedMs,
  dictationError,
  dictationLevel,
  dictationModel,
  dictationProgress,
  dictationState,
  dismissDictationError,
  formatDictationElapsed,
  stopDictation,
} from '../lib/dictation';

const DictationBar: Component = () => {
  const active = () => dictationState() !== 'idle';

  const statusText = () => {
    switch (dictationState()) {
      case 'downloading':
        return `Downloading Whisper ${dictationModel()} (${dictationProgress()}%)`;
      case 'loading':
        return `Loading Whisper ${dictationModel()}...`;
      case 'listening':
        return `Listening ${formatDictationElapsed(dictationElapsedMs())}`;
      case 'transcribing':
        return 'Transcribing...';
      case 'error':
        return dictationError() ?? 'Dictation error';
      default:
        return '';
    }
  };

  return (
    <Show when={active()}>
      <div class="dictation-bar" role="status" aria-live="polite">
        <div class="dictation-bar__status">
          <Show when={dictationState() === 'listening'}>
            <span
              class="dictation-bar__pulse"
              style={{
                transform: `scale(${(1 + dictationLevel() * 0.55).toFixed(2)})`,
              }}
              aria-hidden="true"
            />
          </Show>
          <span class="dictation-bar__label">{statusText()}</span>
        </div>

        <Show when={dictationState() === 'downloading'}>
          <div class="dictation-bar__progress" aria-hidden="true">
            <div
              class="dictation-bar__progress-fill"
              style={{ width: `${dictationProgress()}%` }}
            />
          </div>
        </Show>

        <div class="dictation-bar__actions">
          <Show when={dictationState() === 'listening'}>
            <button
              type="button"
              class="dictation-bar__btn"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => cancelDictation()}
            >
              Cancel
            </button>
            <button
              type="button"
              class="dictation-bar__btn dictation-bar__btn--primary"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => stopDictation()}
            >
              Done
            </button>
          </Show>

          <Show when={dictationState() === 'downloading' || dictationState() === 'loading'}>
            <button
              type="button"
              class="dictation-bar__btn"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => cancelDictation()}
            >
              Cancel
            </button>
          </Show>

          <Show when={dictationState() === 'error'}>
            <button
              type="button"
              class="dictation-bar__btn"
              onClick={() => dismissDictationError()}
            >
              Dismiss
            </button>
          </Show>
        </div>
      </div>
    </Show>
  );
};

export default DictationBar;
