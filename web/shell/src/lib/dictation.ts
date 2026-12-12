import { createSignal } from 'solid-js';
import { addToast } from '../stores/toasts';
import { hasNativeDictation } from './mobile';

export type DictationState =
  | 'idle'
  | 'downloading'
  | 'loading'
  | 'listening'
  | 'transcribing'
  | 'error';

export type WhisperModelId = 'tiny.en' | 'base.en' | 'small.en';

export interface DictationStatus {
  state: DictationState;
  model: WhisperModelId;
  models: WhisperModelId[];
  modelReady: boolean;
  progress: number;
  elapsedMs: number;
  level: number;
  error: string | null;
  permissionGranted: boolean;
}

export interface DictationResultDetail {
  text: string;
  durationMs: number;
  model: WhisperModelId;
}

const DEFAULT_MODELS: WhisperModelId[] = ['tiny.en', 'base.en', 'small.en'];

const [dictationState, setDictationState] = createSignal<DictationState>('idle');
const [dictationModel, setDictationModel] = createSignal<WhisperModelId>('base.en');
const [dictationModels, setDictationModels] = createSignal<WhisperModelId[]>(DEFAULT_MODELS);
const [dictationModelReady, setDictationModelReady] = createSignal(false);
const [dictationProgress, setDictationProgress] = createSignal(0);
const [dictationElapsedMs, setDictationElapsedMs] = createSignal(0);
const [dictationLevel, setDictationLevel] = createSignal(0);
const [dictationError, setDictationError] = createSignal<string | null>(null);

export {
  dictationState,
  dictationModel,
  dictationModels,
  dictationModelReady,
  dictationProgress,
  dictationElapsedMs,
  dictationLevel,
  dictationError,
};

let initialized = false;
let lastEditableTarget: HTMLElement | null = null;

function isTextInputElement(el: Element): el is HTMLInputElement {
  if (el.tagName !== 'INPUT') return false;
  const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
  return type === 'text' || type === 'search' || type === 'url' || type === 'email' || type === 'tel';
}

function isEditableTarget(el: unknown): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.tagName === 'VOID-COMPOSE-INPUT' || el.tagName === 'TEXTAREA' || isTextInputElement(el)) {
    return !(el as HTMLInputElement).disabled && !(el as HTMLInputElement).readOnly;
  }
  return el.isContentEditable;
}

function resolveEditableFromEvent(e: Event): HTMLElement | null {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  let fallback: HTMLElement | null = null;
  for (const node of path) {
    if (node instanceof HTMLElement && node.tagName === 'VOID-COMPOSE-INPUT') {
      return isEditableTarget(node) ? node : null;
    }
    if (!fallback && isEditableTarget(node)) {
      fallback = node;
    }
  }
  return fallback;
}

function getDeepActiveElement(): Element | null {
  let active: Element | null = document.activeElement;
  while (active && 'shadowRoot' in active && active.shadowRoot?.activeElement) {
    if (active.tagName === 'VOID-COMPOSE-INPUT') return active;
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function findBestEditableTarget(): HTMLElement | null {
  if (lastEditableTarget && lastEditableTarget.isConnected && isEditableTarget(lastEditableTarget)) {
    return lastEditableTarget;
  }
  const active = getDeepActiveElement();
  if (isEditableTarget(active)) return active;

  const compose = document.querySelector('void-compose-input');
  if (isEditableTarget(compose)) return compose;

  const textareas = Array.from(document.querySelectorAll('textarea'));
  for (const ta of textareas) {
    if (isEditableTarget(ta) && ta.offsetParent !== null) return ta;
  }
  return null;
}

function spliceText(current: string, start: number, end: number, text: string) {
  const before = current.slice(0, start);
  const after = current.slice(end);
  const needsLeadingSpace =
    before.length > 0 && !/\s$/.test(before) && !/^[,.;:!?)}\]]/.test(text);
  const needsTrailingSpace = after.length > 0 && !/^\s/.test(after);
  const inserted = `${needsLeadingSpace ? ' ' : ''}${text}${needsTrailingSpace ? ' ' : ''}`;
  return {
    nextValue: `${before}${inserted}${after}`,
    caretPos: before.length + inserted.length,
  };
}

function setNativeControlValue(el: HTMLTextAreaElement | HTMLInputElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

export function insertDictatedText(rawText: string): boolean {
  const text = rawText.trim();
  if (!text) return false;

  const insertEvent = new CustomEvent('workfort:dictation-insert', {
    cancelable: true,
    detail: { text },
  });
  if (!window.dispatchEvent(insertEvent)) {
    return true;
  }

  const target = findBestEditableTarget();
  if (!target) {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
      addToast('info', 'Dictation copied to clipboard');
    } else {
      addToast('info', text);
    }
    return false;
  }

  if (target.tagName === 'VOID-COMPOSE-INPUT') {
    const inner = target.shadowRoot?.querySelector('textarea');
    if (inner instanceof HTMLTextAreaElement) {
      const cur = inner.value;
      const start = typeof inner.selectionStart === 'number' ? inner.selectionStart : cur.length;
      const end = typeof inner.selectionEnd === 'number' ? inner.selectionEnd : start;
      const { nextValue, caretPos } = spliceText(cur, start, end, text);
      setNativeControlValue(inner, nextValue);
      inner.focus();
      try {
        inner.setSelectionRange(caretPos, caretPos);
      } catch {
        // Ignore selection errors if element rejects range changes.
      }
      inner.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      return true;
    }
  }

  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    const cur = target.value;
    const start = typeof target.selectionStart === 'number' ? target.selectionStart : cur.length;
    const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : start;
    const { nextValue, caretPos } = spliceText(cur, start, end, text);
    setNativeControlValue(target, nextValue);
    target.focus();
    try {
      target.setSelectionRange(caretPos, caretPos);
    } catch {
      // Ignore selection errors on inputs without selection ranges.
    }
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    return true;
  }

  if (target.isContentEditable) {
    target.focus();
    try {
      document.execCommand('insertText', false, text);
      return true;
    } catch {
      target.textContent = `${target.textContent ?? ''}${text}`;
      target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      return true;
    }
  }

  return false;
}

function applyStatus(status: Partial<DictationStatus> | null | undefined): void {
  if (!status) return;
  if (status.state) setDictationState(status.state);
  if (status.model) setDictationModel(status.model);
  if (Array.isArray(status.models) && status.models.length > 0) {
    setDictationModels(status.models);
  }
  if (typeof status.modelReady === 'boolean') setDictationModelReady(status.modelReady);
  if (typeof status.progress === 'number') setDictationProgress(status.progress);
  if (typeof status.elapsedMs === 'number') setDictationElapsedMs(status.elapsedMs);
  if (typeof status.level === 'number') setDictationLevel(status.level);
  if (status.error !== undefined) setDictationError(status.error);

  if (status.state === 'error' && status.error) {
    addToast('error', status.error);
  }
}

export function getDictationStatusSnapshot(): DictationStatus | null {
  const raw = window.WorkFortAndroid?.getDictationStatus?.();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DictationStatus;
  } catch {
    return null;
  }
}

export function startDictation(): void {
  window.WorkFortAndroid?.startDictation?.();
}

export function stopDictation(): void {
  window.WorkFortAndroid?.stopDictation?.();
}

export function cancelDictation(): void {
  window.WorkFortAndroid?.cancelDictation?.();
}

export function setWhisperModel(modelId: WhisperModelId): void {
  window.WorkFortAndroid?.setWhisperModel?.(modelId);
}

export function downloadWhisperModel(modelId: WhisperModelId): void {
  window.WorkFortAndroid?.downloadWhisperModel?.(modelId);
}

export function toggleDictation(): void {
  const state = dictationState();
  if (state === 'listening') {
    stopDictation();
  } else if (state === 'downloading' || state === 'loading') {
    cancelDictation();
  } else if (state === 'idle' || state === 'error') {
    startDictation();
  }
}

export function cycleWhisperModel(): void {
  const models = dictationModels();
  const idx = models.indexOf(dictationModel());
  const next = models[(idx + 1) % models.length] ?? 'base.en';
  setWhisperModel(next);
}

export function dismissDictationError(): void {
  setDictationError(null);
  if (dictationState() === 'error') {
    setDictationState('idle');
  }
}

export function formatDictationElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function initDictation(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  document.addEventListener(
    'focusin',
    (e) => {
      const target = resolveEditableFromEvent(e);
      if (target) {
        lastEditableTarget = target;
      }
    },
    true,
  );

  window.addEventListener('workfort:dictation-state', (ev) => {
    const detail = (ev as CustomEvent<Partial<DictationStatus>>).detail;
    applyStatus(detail);
  });

  window.addEventListener('workfort:dictation-result', (ev) => {
    const detail = (ev as CustomEvent<DictationResultDetail>).detail;
    if (detail?.text) {
      insertDictatedText(detail.text);
    }
  });

  if (hasNativeDictation()) {
    applyStatus(getDictationStatusSnapshot());
  }

  window.WorkFortVoice = {
    available: hasNativeDictation,
    start: startDictation,
    stop: stopDictation,
    cancel: cancelDictation,
    getStatus: getDictationStatusSnapshot,
    setModel: setWhisperModel,
    downloadModel: downloadWhisperModel,
  };
}
