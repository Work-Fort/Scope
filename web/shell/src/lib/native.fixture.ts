// SPDX-License-Identifier: Apache-2.0
import type { WorkFortHost } from './host';

/**
 * An app around the page, for tests that only care about its commands:
 *
 *   vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));
 *   enterNative(async (command, args) => …);
 *
 * It replaces `host.ts` at its interface. Its HTTP is tested with `FakeHost` (`host.fixture.ts`).
 */
export interface Native {
  invoke: (command: string, args?: any) => unknown;
  /** Android if the page has `WorkFortAndroid`, else desktop. */
  platform?: 'desktop' | 'android';
  /** All of them by default. */
  capabilities?: readonly string[];
  hourCycle?: 'h12' | 'h23';
}

// On the window: tests load their modules again.
const slot = window as { __testNative?: Native };

export function enterNative(invoke: Native['invoke'], more: Omit<Native, 'invoke'> = {}): Native {
  return (slot.__testNative = { invoke, ...more });
}

export function leaveNative(): void {
  delete slot.__testNative;
}

/** `host.ts` with the app of {@link enterNative}; as it is while there is none. */
export async function hostWithNative<T>(original: () => Promise<T>): Promise<T> {
  const real = (await original()) as T & typeof import('./host');
  const native = () => slot.__testNative;
  const info = (n: Native): WorkFortHost => ({
    version: 1, transport: 'loopback', platform: n.platform ?? (window.WorkFortAndroid ? 'android' : 'desktop'), capabilities: n.capabilities ?? [],
  });
  return {
    ...real,
    loopbackHost: () => {
      const n = native();
      return n ? { info: info(n), hourCycle: n.hourCycle, pendingCallbackUrl: '', pendingRoute: '' } : real.loopbackHost();
    },
    isNativeApp: () => Boolean(native()) || real.isNativeApp(),
    hostHas: (command: string) => {
      const n = native();
      return n ? (n.capabilities?.includes(command) ?? true) : real.hostHas(command);
    },
    invokeHost: async (command: string, args?: Record<string, unknown>) => {
      const n = native();
      return n ? n.invoke(command, args) : real.invokeHost(command, args);
    },
  };
}
