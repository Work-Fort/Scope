import { createMemo, Show, For, Loading, Switch, Match, type Component } from 'solid-js';
import { useNavigate } from '@solidjs/router';
import { fetchForts, checkFortServices, type FortInfo } from '../lib/api';
import { isTauri, peekPendingRoute } from '../lib/mobile';
import { getLastLocation } from '../lib/last-location';
import { voidOn } from '../lib/void-events';
import Redirect from './redirect';

/** Names of the Pylon forts that expose any service over plain HTTP. */
async function httpWarningsFor(forts: FortInfo[]): Promise<Record<string, boolean>> {
  const results = await Promise.all(
    forts
      .filter((f) => f.pylon)
      .map(async (f) => {
        const services = await checkFortServices(f.name);
        return [f.name, services.some((s) => s.base_url?.startsWith('http://'))] as const;
      }),
  );
  const warnings: Record<string, boolean> = {};
  for (const [name, hasHttp] of results) {
    if (hasHttp) warnings[name] = true;
  }
  return warnings;
}

/**
 * Where to go from `/` given the saved last location: the last fort (and its
 * saved sub-route, unless a notification route is pending) when it still
 * exists, else null.
 */
export function restoreTarget(fortNames: readonly string[]): string | null {
  const saved = getLastLocation();
  if (!saved?.lastFort || !fortNames.includes(saved.lastFort)) return null;
  const fort = saved.lastFort;
  const sub = peekPendingRoute() ? null : saved.perFort[fort];
  return `/forts/${fort}${sub ?? ''}`;
}

const FortPicker: Component = () => {
  const navigate = useNavigate();
  const forts = createMemo(() => fetchForts());
  const httpWarnings = createMemo(() => httpWarningsFor(forts()));
  const restore = createMemo(() => {
    const names = forts().map((f) => f.name);
    return restoreTarget(names.length === 0 && isTauri() ? ['default'] : names);
  });

  return (
    <Loading fallback={<void-skeleton shape="rectangular" style="width: 100%; height: 200px;" />}>
      <Switch fallback={<div class="shell-unavailable">No forts configured.</div>}>
        <Match when={restore()}>
          {(href) => <Redirect href={href()} />}
        </Match>
        <Match when={forts().length > 1}>
          <div class="fort-picker">
            <h2 class="fort-picker__title">Select a Fort</h2>
            <void-list dividers>
              <For each={forts()}>
                {(fort) => (
                  <void-list-item
                    interactive
                    ref={voidOn('void-list-item', 'void-click', () => navigate(`/forts/${fort.name}`))}
                  >
                    {fort.name}
                    <Show when={httpWarnings()[fort.name]}>
                      <void-badge color="warning">HTTP</void-badge>
                    </Show>
                  </void-list-item>
                )}
              </For>
            </void-list>
          </div>
        </Match>
        <Match when={forts().length === 1}>
          <Redirect href={`/forts/${forts()[0].name}`} />
        </Match>
        <Match when={isTauri()}>
          <Redirect href="/forts/default" />
        </Match>
      </Switch>
    </Loading>
  );
};

export default FortPicker;
