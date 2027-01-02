import { createSignal, type Accessor } from 'solid-js';

type Next<T> = T | ((prev: T) => T);

/**
 * A signal for module-level stores whose imperative code reads its own writes.
 *
 * Solid 2 commits signal writes on the next microtask (`setX(v); x()` still
 * returns the previous value until then). Store functions here write state and
 * then act on it at once (persist, publish to remotes, apply to `<html>`), as
 * Solid 1 allowed. The accessor of this signal subscribes like any signal but
 * returns the latest write, so that code keeps working; reactive readers
 * (JSX, memos, effects) still update on the next flush. Not for function values.
 *
 * `ownedWrite`: components may write it too, such as when they are cleaned up.
 */
export function createSyncSignal<T>(initial: T, options?: { ownedWrite?: boolean }): [get: Accessor<T>, set: (next: Next<T>) => T] {
  let current = initial;
  const [read, write] = createSignal<T>(initial as Exclude<T, Function>, options);
  const get = (): T => {
    read();
    return current;
  };
  const set = (next: Next<T>): T => {
    current = typeof next === 'function' ? (next as (prev: T) => T)(current) : next;
    const value = current;
    write(() => value);
    return value;
  };
  return [get, set];
}
