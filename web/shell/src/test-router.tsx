import type { Component } from 'solid-js';
import { render } from '@solidjs/web';
import { createRouter, memoryHistory, type MemoryHistoryAdapter } from '@solidjs/router';

/** Renders `component` under `/forts/:fort` plus `route` with an in-memory router at `path`. */
export function renderAtRoute(
  path: string,
  component: Component,
  root: HTMLElement,
  route = '/*rest',
): { history: MemoryHistoryAdapter; dispose: () => void } {
  const history = memoryHistory(path);
  const Router = createRouter({
    history,
    routes: [{ path: `/forts/:fort${route}`, component }],
  });
  const dispose = render(() => <Router />, root);
  return { history, dispose };
}
