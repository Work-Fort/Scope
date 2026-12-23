// SPDX-License-Identifier: Apache-2.0
import { Show, createEffect, createMemo, createSignal, type Component } from 'solid-js';
import { Choice } from '../access/parts';
import { getBadgeWindow, setBadgeWindow, type BadgeWindow } from '../lib/flow-preferences';
import { voidOn } from '../lib/void-events';
import { fortName, isAuthRequired, services } from '../stores/services';
import { addToast } from '../stores/toasts';

const LABEL = 'Count items due within';
const HOUR = 3600;
const DAY = 24 * HOUR;
const ANY_TIME = 'any';

const PRESETS: Array<{ window: BadgeWindow; label: string }> = [
  { window: null, label: 'Any time' },
  { window: HOUR, label: '1 hour' },
  { window: DAY, label: '24 hours' },
  { window: 3 * DAY, label: '3 days' },
  { window: 7 * DAY, label: '1 week' },
];

/** A window that is not a preset (other Flow clients can set any), in its largest whole unit. */
export function windowLabel(seconds: number): string {
  if (seconds === 0) return 'Only overdue';
  const units: Array<[number, string]> = [[DAY, 'day'], [HOUR, 'hour'], [60, 'minute'], [1, 'second']];
  const [size, unit] = units.find(([s]) => seconds % s === 0) ?? [1, 'second'];
  const count = seconds / size;
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

const toValue = (window: BadgeWindow) => (window === null ? ANY_TIME : String(window));
const fromValue = (value: string): BadgeWindow => (value === ANY_TIME ? null : Number(value));

/** The presets, plus the stored window when it is not one of them. */
export function windowOptions(stored: BadgeWindow): Array<{ value: string; label: string }> {
  const options = PRESETS.map((p) => ({ value: toValue(p.window), label: p.label }));
  if (stored !== null && !PRESETS.some((p) => p.window === stored)) {
    options.push({ value: toValue(stored), label: windowLabel(stored) });
  }
  return options;
}

type State =
  | { kind: 'hidden' }
  | { kind: 'failed' }
  /** `stored` is what Flow has, `shown` the choice on screen while it saves. */
  | { kind: 'ready'; stored: BadgeWindow; shown: BadgeWindow };

/**
 * Settings > Notifications: which items the action badge counts. Flow keeps the
 * window and counts the badge. Hidden without a connected Flow that has it.
 */
const BadgeWindowSettings: Component = () => {
  const [state, setState] = createSignal<State>({ kind: 'hidden' });
  const [attempt, setAttempt] = createSignal(0);
  // A memo, so that a service poll that changes nothing here doesn't load again.
  const fort = createMemo(() =>
    !isAuthRequired() && services().some((s) => s.name === 'flow' && s.connected && s.enabled) ? fortName() : '');

  // Per fort and load: the writer of `ready` choices.
  let change: (next: BadgeWindow) => void = () => {};

  createEffect(
    () => [fort(), attempt()] as const,
    ([name]) => {
      setState({ kind: 'hidden' });
      if (!name) return;
      const abort = new AbortController();
      const show = (next: State) => {
        if (!abort.signal.aborted) setState(next);
      };
      getBadgeWindow(name, abort.signal).then(
        (window) => {
          if (window === undefined) return;
          change = saver(name, window, show);
          show({ kind: 'ready', stored: window, shown: window });
        },
        () => show({ kind: 'failed' }),
      );
      return () => abort.abort();
    },
  );

  return (
    <Show when={state().kind !== 'hidden'}>
      <void-rows data-badge-window>
        <void-row>
          <void-row-text>
            <span>{LABEL}</span>
            <span data-void-type="caption">
              {state().kind === 'failed'
                ? 'Could not load this setting.'
                : 'For the badge on the app menu. Overdue items and items with no due date always count.'}
            </span>
          </void-row-text>
          <Show
            when={((s) => (s.kind === 'ready' ? s : undefined))(state())}
            fallback={
              <void-button
                size="sm"
                variant="outline"
                ref={voidOn('void-button', 'void-click', () => setAttempt((n) => n + 1))}
              >
                Try again
              </void-button>
            }
          >
            {(s) => (
              <Choice
                label={LABEL}
                value={toValue(s().shown)}
                options={windowOptions(s().stored)}
                onChange={(value) => change(fromValue(value))}
              />
            )}
          </Show>
        </void-row>
      </void-rows>
    </Show>
  );
};

/** Saves one choice at a time, so the last one made is the one Flow keeps. */
function saver(fort: string, stored: BadgeWindow, show: (next: State) => void): (next: BadgeWindow) => void {
  let queued: { window: BadgeWindow } | undefined;
  let saving = false;
  return async (next) => {
    queued = { window: next };
    show({ kind: 'ready', stored, shown: next });
    if (saving) return;
    saving = true;
    while (queued) {
      const { window }: { window: BadgeWindow } = queued;
      queued = undefined;
      try {
        stored = await setBadgeWindow(fort, window);
      } catch {
        if (!queued) addToast('error', 'Could not save which items the badge counts');
      }
    }
    saving = false;
    show({ kind: 'ready', stored, shown: stored });
  };
}

export default BadgeWindowSettings;
