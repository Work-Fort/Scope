import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./mobile')>()),
  getServiceBadges: vi.fn(async () => ({ flow: 3, hive: 0 })),
}));

import { hydrateServiceBadges } from './desktop-bridge';
import { clearServiceBadges, serviceBadges } from '../stores/service-badges';

describe('hydrateServiceBadges', () => {
  afterEach(() => clearServiceBadges());

  it('loads the counts Rust kept (get_service_badges)', async () => {
    await hydrateServiceBadges();
    expect(serviceBadges()).toEqual({ flow: 3 });
  });
});
