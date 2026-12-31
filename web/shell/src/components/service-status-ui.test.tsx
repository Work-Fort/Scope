// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it } from 'vitest';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';
import { handleShellWsMessage } from '../stores/services';
import ServiceStatus from './service-status';

const push = (data: unknown[]) => { handleShellWsMessage('home', { type: 'services_changed', data }); flush(); };
/** The state in the UI column of a fort's only service. */
const uiState = () => {
  const states = document.querySelectorAll('.service-status__table tbody td:nth-child(3) void-state');
  expect(states).toHaveLength(1);
  return { text: states[0].textContent!.trim(), color: states[0].getAttribute('color') };
};

let dispose: (() => void) | undefined;
const show = (service: { connected: boolean; ui: boolean }) => {
  push([{ name: 'flow', label: 'Flow', route: '/flow', display: 'nav', ...service }]);
  const root = document.createElement('div');
  document.body.append(root);
  ({ dispose } = renderAtRoute('/forts/home/status', () => <ServiceStatus />, root));
  flush();
};
afterEach(() => {
  dispose?.();
  push([]);
  document.body.innerHTML = '';
});

it('shows the UI of a disconnected service as Unavailable in grey, never as Available', () => {
  show({ connected: false, ui: true });
  expect(uiState()).toEqual({ text: 'Unavailable', color: 'default' });
});

it('shows the UI of a connected service as Available in green', () => {
  show({ connected: true, ui: true });
  expect(uiState()).toEqual({ text: 'Available', color: 'success' });
});

it.each([true, false])('shows a service without a UI as No UI in grey (connected: %s)', (connected) => {
  show({ connected, ui: false });
  expect(uiState()).toEqual({ text: 'No UI', color: 'default' });
});

it('follows a service that disconnects and comes back', () => {
  show({ connected: true, ui: true });
  const flow = { name: 'flow', label: 'Flow', route: '/flow', display: 'nav', ui: true };
  push([{ ...flow, connected: false }]);
  expect(uiState()).toEqual({ text: 'Unavailable', color: 'default' });
  push([{ ...flow, connected: true }]);
  expect(uiState()).toEqual({ text: 'Available', color: 'success' });
});
