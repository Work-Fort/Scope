import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPlayBuild } from './app-variant';

describe('Google Play build', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is off unless the build says so', () => {
    expect(isPlayBuild()).toBe(false);
    vi.stubGlobal('__WORKFORT_STORE__', null);
    expect(isPlayBuild()).toBe(false);
    vi.stubGlobal('__WORKFORT_STORE__', 'play');
    expect(isPlayBuild()).toBe(true);
  });
});
