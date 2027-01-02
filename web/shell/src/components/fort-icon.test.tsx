// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { applyFortIcon, fortIcon, resetFortIconsForTests } from '../lib/fort-icon';
import { savedSettings } from '../lib/saved-settings.fixture';
import FortIcon from './fort-icon';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

describe('FortIcon', () => {
  let dispose = () => {};
  const el = () => document.querySelector('.fort-icon')!;
  const own = () => el().querySelector<HTMLImageElement>('img[src*="/api/fort-icon"]');
  const workfort = () => el().querySelectorAll('img:not([src*="/api/fort-icon"])').length;
  const fire = (type: string) => {
    own()!.dispatchEvent(new Event(type));
    flush();
  };
  const show = (sha256?: string) => {
    applyFortIcon('home', { sha256, sizes: [] });
    flush();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    savedSettings.clear();
    resetFortIconsForTests();
    show(A);
    const root = document.body.appendChild(document.createElement('div'));
    dispose = render(() => <FortIcon fort="home" size={24} />, root);
    flush();
  });
  afterEach(() => {
    dispose();
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('never shows the WorkFort icon first when the own one is there soon', () => {
    expect([el().getAttribute('data-fort-icon'), workfort()]).toEqual(['loading', 0]);
    fire('load');
    vi.advanceTimersByTime(5_000);
    flush();
    expect([el().getAttribute('data-fort-icon'), workfort()]).toEqual(['own', 0]);
  });

  it('shows the WorkFort icon while the own one is slow', () => {
    vi.advanceTimersByTime(1_500);
    flush();
    expect([el().getAttribute('data-fort-icon'), workfort()]).toEqual(['default', 1]);
    fire('load');
    expect([el().getAttribute('data-fort-icon'), workfort()]).toEqual(['own', 0]);
  });

  it('shows the WorkFort icon instead of a broken picture, until there is another one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 502 })));
    fire('error');
    expect([own(), workfort(), fortIcon('home').version]).toEqual([null, 1, A]);
    show(B);
    expect(own()!.src).toContain(B);
    fire('load');
    show();
    expect([own(), workfort()]).toEqual([null, 1]);
  });
});
