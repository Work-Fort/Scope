import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderAtRoute } from '../test-router';
import AppLauncher from './app-launcher';
import { handleShellWsMessage } from '../stores/services';

const service = (name: string, label: string) => ({
  name,
  label,
  route: `/${name}`,
  ui: true,
  connected: true,
});

const setServices = (data: unknown[]) =>
  handleShellWsMessage('home', { type: 'services_changed', data });

describe('App launcher icons', () => {
  let dispose: () => void;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    setServices([service('combine', 'Combine'), service('mystery', 'Mystery')]);
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute('/forts/home/combine', () => <AppLauncher />, root));
  });

  afterEach(() => {
    dispose();
    setServices([]);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  const iconOf = (label: string) => {
    const tile = [...document.querySelectorAll('.app-launcher__tile')].find(
      (t) => t.textContent?.trim() === label,
    )!;
    return tile.querySelector('.app-launcher__icon > svg')!;
  };

  it('gives Combine its git-branch icon instead of the generic grid', () => {
    const icon = iconOf('Combine');
    expect(icon.getAttribute('data-icon')).toBe('combine');
    expect(icon.querySelectorAll('circle')).toHaveLength(2);
    expect(icon.querySelector('path')).not.toBeNull();
    expect(icon.querySelector('rect')).toBeNull();
  });

  it('falls back to the four-square grid for unknown services', () => {
    const icon = iconOf('Mystery');
    expect(icon.hasAttribute('data-icon')).toBe(false);
    expect(icon.querySelectorAll('rect')).toHaveLength(4);
  });
});
