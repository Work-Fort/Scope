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

export type WhisperModelId = 'live.en' | 'tiny.en' | 'base.en' | 'small.en';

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
  streaming?: boolean;
}

export interface DictationPartialDetail {
  text: string;
  model: WhisperModelId;
}

export interface DictationStartOptions {
  target?: HTMLElement | null;
  onPartial?: (text: string) => void;
  onResult?: (text: string, detail: DictationResultDetail) => void;
}

const DEFAULT_MODELS: WhisperModelId[] = ['live.en', 'tiny.en', 'base.en', 'small.en'];
const OPT_OUT_SELECTOR = '[data-wf-voice="custom"], [data-wf-voice="off"]';

const [dictationState, setDictationState] = createSignal<DictationState>('idle');
const [dictationModel, setDictationModel] = createSignal<WhisperModelId>('live.en');
const [dictationModels, setDictationModels] = createSignal<WhisperModelId[]>(DEFAULT_MODELS);
const [dictationModelReady, setDictationModelReady] = createSignal(false);
const [dictationProgress, setDictationProgress] = createSignal(0);
const [dictationElapsedMs, setDictationElapsedMs] = createSignal(0);
const [dictationLevel, setDictationLevel] = createSignal(0);
const [dictationError, setDictationError] = createSignal<string | null>(null);
const [dictationPermissionGranted, setDictationPermissionGranted] = createSignal(false);
const [activeEditableTarget, setActiveEditableTarget] = createSignal<HTMLElement | null>(null);

export {
  dictationState,
  dictationModel,
  dictationModels,
  dictationModelReady,
  dictationProgress,
  dictationElapsedMs,
  dictationLevel,
  dictationError,
  dictationPermissionGranted,
  activeEditableTarget,
};

let initialized = false;
let lastEditableTarget: HTMLElement | null = null;
let pendingOptions: DictationStartOptions | null = null;
let liveSession: {
  ctrl: HTMLTextAreaElement | HTMLInputElement;
  basePrefix: string;
  baseSuffix: string;
  applied: boolean;
} | null = null;
let blurTimer: number | undefined;
const lastSelection = new WeakMap<HTMLElement, { start: number; end: number }>();
const subscribers = new Set<(status: DictationStatus) => void>();

function currentStatusSnapshot(): DictationStatus {
  return {
    state: dictationState(),
    model: dictationModel(),
    models: dictationModels(),
    modelReady: dictationModelReady(),
    progress: dictationProgress(),
    elapsedMs: dictationElapsedMs(),
    level: dictationLevel(),
    error: dictationError(),
    permissionGranted: dictationPermissionGranted(),
  };
}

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

function resolveEditableFromNode(node: unknown): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  const compose = node.closest('void-compose-input');
  if (compose && isEditableTarget(compose)) return compose;
  if (isEditableTarget(node)) return node;
  return null;
}

function resolveEditableFromEvent(e: Event): HTMLElement | null {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  for (const node of path) {
    if (node instanceof HTMLElement && node.tagName === 'VOID-COMPOSE-INPUT' && isEditableTarget(node)) {
      return node;
    }
  }
  for (const node of path) {
    if (isEditableTarget(node)) {
      return resolveEditableFromNode(node);
    }
  }
  return null;
}

function getDeepActiveElement(): Element | null {
  let active: Element | null = document.activeElement;
  while (active && 'shadowRoot' in active && active.shadowRoot?.activeElement) {
    if (active.tagName === 'VOID-COMPOSE-INPUT') return active;
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function getSelectionControl(target: HTMLElement): HTMLTextAreaElement | HTMLInputElement | null {
  if (target.tagName === 'VOID-COMPOSE-INPUT') {
    const inner = target.querySelector('textarea') ?? target.shadowRoot?.querySelector('textarea');
    return inner instanceof HTMLTextAreaElement ? inner : null;
  }
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    return target;
  }
  return null;
}

function recordSelection(target: HTMLElement | null): void {
  if (!target) return;
  const ctrl = getSelectionControl(target);
  if (!ctrl) return;
  try {
    const start = typeof ctrl.selectionStart === 'number' ? ctrl.selectionStart : ctrl.value.length;
    const end = typeof ctrl.selectionEnd === 'number' ? ctrl.selectionEnd : start;
    lastSelection.set(ctrl, { start, end });
  } catch {
    // Ignore inputs that disallow reading selectionStart/End (e.g. non-text types).
  }
}

function findBestEditableTarget(): HTMLElement | null {
  if (lastEditableTarget && lastEditableTarget.isConnected && isEditableTarget(lastEditableTarget)) {
    return lastEditableTarget;
  }
  const active = resolveEditableFromNode(getDeepActiveElement());
  if (active) return active;

  const compose = document.querySelector('void-compose-input');
  if (isEditableTarget(compose)) return compose;

  const textareas = Array.from(document.querySelectorAll('textarea'));
  for (const ta of textareas) {
    if (isEditableTarget(ta) && ta.offsetParent !== null) return ta;
  }
  return null;
}

function spliceLiveParts(before: string, after: string, text: string) {
  const needsLeadingSpace =
    before.length > 0 && !/\s$/.test(before) && !/^[,.;:!?)}\]]/.test(text);
  const needsTrailingSpace = after.length > 0 && !/^\s/.test(after);
  const inserted = `${needsLeadingSpace ? ' ' : ''}${text}${needsTrailingSpace ? ' ' : ''}`;
  return {
    nextValue: `${before}${inserted}${after}`,
    caretPos: before.length + inserted.length,
  };
}

function spliceText(current: string, start: number, end: number, text: string) {
  const safeStart = Math.max(0, Math.min(start, current.length));
  const safeEnd = Math.max(safeStart, Math.min(end, current.length));
  const before = current.slice(0, safeStart);
  const after = current.slice(safeEnd);
  return spliceLiveParts(before, after, text);
}

function applyLiveText(rawText: string): boolean {
  const text = rawText.trim();
  if (!text) return false;

  if (!liveSession || !liveSession.ctrl.isConnected) {
    const explicit = pendingOptions?.target;
    const target =
      explicit && explicit.isConnected && isEditableTarget(explicit)
        ? explicit
        : findBestEditableTarget();
    const ctrl = target ? getSelectionControl(target) : null;
    if (!ctrl) return false;

    const cur = ctrl.value;
    const deepActive = getDeepActiveElement();
    const isFocused = document.activeElement === ctrl || deepActive === ctrl;
    const saved = lastSelection.get(ctrl);
    const start = isFocused && typeof ctrl.selectionStart === 'number'
      ? ctrl.selectionStart
      : (saved?.start ?? cur.length);
    const end = isFocused && typeof ctrl.selectionEnd === 'number'
      ? ctrl.selectionEnd
      : (saved?.end ?? start);
    const safeStart = Math.max(0, Math.min(start, cur.length));
    const safeEnd = Math.max(safeStart, Math.min(end, cur.length));

    liveSession = {
      ctrl,
      basePrefix: cur.slice(0, safeStart),
      baseSuffix: cur.slice(safeEnd),
      applied: false,
    };
  }

  const { ctrl, basePrefix, baseSuffix } = liveSession;
  const { nextValue, caretPos } = spliceLiveParts(basePrefix, baseSuffix, text);
  setNativeControlValue(ctrl, nextValue);
  try {
    ctrl.setSelectionRange(caretPos, caretPos);
  } catch {
    // Ignore selection errors if element rejects range changes.
  }
  lastSelection.set(ctrl, { start: caretPos, end: caretPos });
  ctrl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  liveSession.applied = true;
  return true;
}

function revertLiveText(): void {
  if (liveSession?.applied && liveSession.ctrl.isConnected) {
    const { ctrl, basePrefix, baseSuffix } = liveSession;
    setNativeControlValue(ctrl, `${basePrefix}${baseSuffix}`);
    try {
      ctrl.setSelectionRange(basePrefix.length, basePrefix.length);
    } catch {
      // Ignore selection errors if element rejects range changes.
    }
    lastSelection.set(ctrl, { start: basePrefix.length, end: basePrefix.length });
    ctrl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }
  liveSession = null;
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

function insertIntoTextControl(ctrl: HTMLTextAreaElement | HTMLInputElement, text: string): boolean {
  const cur = ctrl.value;
  const deepActive = getDeepActiveElement();
  const isFocused = document.activeElement === ctrl || deepActive === ctrl;
  const saved = lastSelection.get(ctrl);
  const start = isFocused && typeof ctrl.selectionStart === 'number'
    ? ctrl.selectionStart
    : (saved?.start ?? cur.length);
  const end = isFocused && typeof ctrl.selectionEnd === 'number'
    ? ctrl.selectionEnd
    : (saved?.end ?? start);

  const { nextValue, caretPos } = spliceText(cur, start, end, text);
  setNativeControlValue(ctrl, nextValue);
  ctrl.focus();
  try {
    ctrl.setSelectionRange(caretPos, caretPos);
  } catch {
    // Ignore selection errors if element rejects range changes.
  }
  lastSelection.set(ctrl, { start: caretPos, end: caretPos });
  ctrl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  return true;
}

export function insertDictatedText(rawText: string, explicitTarget?: HTMLElement | null): boolean {
  const text = rawText.trim();
  if (!text) return false;

  const insertEvent = new CustomEvent('workfort:dictation-insert', {
    cancelable: true,
    detail: { text },
  });
  if (!window.dispatchEvent(insertEvent)) {
    return true;
  }

  const target =
    explicitTarget && explicitTarget.isConnected && isEditableTarget(explicitTarget)
      ? explicitTarget
      : findBestEditableTarget();
  if (!target) {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
      addToast('info', 'Dictation copied to clipboard');
    } else {
      addToast('info', text);
    }
    return false;
  }

  const ctrl = getSelectionControl(target);
  if (ctrl) {
    return insertIntoTextControl(ctrl, text);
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

function notifySubscribers(): void {
  if (subscribers.size === 0) return;
  const snapshot = currentStatusSnapshot();
  for (const listener of subscribers) {
    try {
      listener(snapshot);
    } catch {
      // Isolate app listener errors from dictation runtime.
    }
  }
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
  if (typeof status.permissionGranted === 'boolean') {
    setDictationPermissionGranted(status.permissionGranted);
  }
  if (status.error !== undefined) setDictationError(status.error);

  if (status.state === 'error' && status.error) {
    pendingOptions = null;
    addToast('error', status.error);
  }
  notifySubscribers();
}

export function subscribeDictation(listener: (status: DictationStatus) => void): () => void {
  subscribers.add(listener);
  listener(currentStatusSnapshot());
  return () => {
    subscribers.delete(listener);
  };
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

export function startDictation(options?: DictationStartOptions): void {
  liveSession = null;
  pendingOptions = options ?? null;
  if (options?.target && options.target.isConnected && isEditableTarget(options.target)) {
    lastEditableTarget = options.target;
    recordSelection(options.target);
  }
  window.WorkFortAndroid?.startDictation?.();
}

export function stopDictation(): void {
  window.WorkFortAndroid?.stopDictation?.();
}

export function cancelDictation(): void {
  revertLiveText();
  pendingOptions = null;
  window.WorkFortAndroid?.cancelDictation?.();
}

export function toggleDictation(options?: DictationStartOptions): void {
  const state = dictationState();
  if (state === 'listening') {
    stopDictation();
  } else if (state === 'downloading' || state === 'loading') {
    cancelDictation();
  } else if (state === 'idle' || state === 'error') {
    startDictation(options);
  }
}

export function setWhisperModel(modelId: WhisperModelId): void {
  window.WorkFortAndroid?.setWhisperModel?.(modelId);
}

export function downloadWhisperModel(modelId: WhisperModelId): void {
  window.WorkFortAndroid?.downloadWhisperModel?.(modelId);
}

export function cycleWhisperModel(): void {
  const models = dictationModels();
  const idx = models.indexOf(dictationModel());
  const next = models[(idx + 1) % models.length] ?? 'live.en';
  setWhisperModel(next);
}

export function dismissDictationError(): void {
  setDictationError(null);
  if (dictationState() === 'error') {
    setDictationState('idle');
    notifySubscribers();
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
      if (!target) return;
      if (blurTimer !== undefined) {
        window.clearTimeout(blurTimer);
        blurTimer = undefined;
      }
      lastEditableTarget = target;
      recordSelection(target);
      if (target.closest(OPT_OUT_SELECTOR)) {
        setActiveEditableTarget(null);
      } else {
        setActiveEditableTarget(target);
      }
    },
    true,
  );

  const handleSelectionUpdate = (e: Event) => {
    const target = resolveEditableFromEvent(e);
    if (target) recordSelection(target);
  };
  document.addEventListener('input', handleSelectionUpdate, true);
  document.addEventListener('keyup', handleSelectionUpdate, true);
  document.addEventListener('mouseup', handleSelectionUpdate, true);
  document.addEventListener('touchend', handleSelectionUpdate, true);
  document.addEventListener('selectionchange', () => {
    const active = resolveEditableFromNode(getDeepActiveElement());
    if (active) recordSelection(active);
  });

  document.addEventListener(
    'focusout',
    () => {
      if (blurTimer !== undefined) {
        window.clearTimeout(blurTimer);
      }
      blurTimer = window.setTimeout(() => {
        blurTimer = undefined;
        const activeEl = getDeepActiveElement();
        if (activeEl instanceof HTMLElement && activeEl.closest('.dictation-fab, .dictation-bar')) {
          return;
        }
        const editable = resolveEditableFromNode(activeEl);
        if (editable && !editable.closest(OPT_OUT_SELECTOR)) {
          setActiveEditableTarget(editable);
        } else {
          setActiveEditableTarget(null);
        }
      }, 220);
    },
    true,
  );

  window.addEventListener('workfort:dictation-state', (ev) => {
    const detail = (ev as CustomEvent<Partial<DictationStatus>>).detail;
    applyStatus(detail);
  });

  window.addEventListener('workfort:dictation-partial', (ev) => {
    const detail = (ev as CustomEvent<DictationPartialDetail>).detail;
    if (!detail?.text) return;
    if (pendingOptions?.onPartial) {
      pendingOptions.onPartial(detail.text);
      return;
    }
    applyLiveText(detail.text);
  });

  window.addEventListener('workfort:dictation-cancel', () => {
    revertLiveText();
    pendingOptions = null;
  });

  window.addEventListener('workfort:dictation-result', (ev) => {
    const detail = (ev as CustomEvent<DictationResultDetail>).detail;
    const opts = pendingOptions;
    pendingOptions = null;
    const hadLiveApplied = Boolean(liveSession?.applied);
    if (!detail?.text) {
      liveSession = null;
      return;
    }
    if (opts?.onResult) {
      liveSession = null;
      opts.onResult(detail.text, detail);
      return;
    }
    if (hadLiveApplied) {
      applyLiveText(detail.text);
      liveSession = null;
      return;
    }
    liveSession = null;
    insertDictatedText(detail.text, opts?.target ?? undefined);
  });

  if (hasNativeDictation()) {
    applyStatus(getDictationStatusSnapshot());
  }

  window.WorkFortVoice = {
    available: hasNativeDictation,
    start: startDictation,
    toggle: toggleDictation,
    stop: stopDictation,
    cancel: cancelDictation,
    getStatus: getDictationStatusSnapshot,
    subscribe: subscribeDictation,
    setModel: setWhisperModel,
    downloadModel: downloadWhisperModel,
  };
}
