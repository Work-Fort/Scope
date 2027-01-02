import { createMemo, createSignal, onSettled, refresh, Errored, Show, For, Loading, Switch, Match, type Component } from 'solid-js';
import { useNavigate } from '@solidjs/router';
import { fetchForts, checkFortServices, type FortInfo } from '../lib/api';
import { getOidcSession, isNativeApp, isDesktopApp, localWizardStateGet, peekPendingRoute } from '../lib/mobile';
import { loadForts } from '../lib/forts';
import { LOCAL_FORT } from '../lib/local-onboarding';
import { parsePersisted } from '../lib/onboarding/deps';
import { getLastLocation } from '../lib/last-location';
import { voidOn } from '../lib/void-events';
import FortIcon from './fort-icon';
import LoadingView from './loading-view';
import Redirect from './redirect';
import OnboardingWizard from './onboarding-wizard';
import PreShellMenu from './pre-shell-menu';
import SettingsDialog, { type SettingsTab } from './settings-dialog';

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

/**
 * Whether `/` shows the Local WorkFort wizard: only in the desktop app, for
 * someone with no fort, or with only the local fort while its setup is still
 * going on. Never on Android, in a browser, or when a fort exists.
 */
export async function wizardNeeded(forts: readonly FortInfo[]): Promise<boolean> {
  if (!isDesktopApp()) return false;
  const saved = parsePersisted(await localWizardStateGet().catch(() => null));
  // A finished setup never comes back, whatever the fort list says.
  if (saved?.done) return false;
  if (forts.length === 0) {
    // The desktop app's own "default" fort counts as a fort too.
    return !(await getOidcSession('default').catch(() => null));
  }
  if (forts.length === 1 && forts[0].name === LOCAL_FORT) {
    return !!saved && saved.started;
  }
  return false;
}

/**
 * Above the picker, which has no top bar: its title, if any, and the menu with Settings,
 * where forts can be added, renamed and removed.
 */
const PickerHeader: Component<{ title?: string; onSettingsClosed: () => void }> = (props) => {
  const [settings, setSettings] = createSignal<SettingsTab | null>(null);
  const close = () => {
    setSettings(null);
    props.onSettingsClosed();
  };
  return (
    <div class="fort-picker__header">
      <Show when={props.title}>{(title) => <h2 class="fort-picker__title">{title()}</h2>}</Show>
      <PreShellMenu onOpen={setSettings} />
      <Show when={settings()}>
        {(tab) => <SettingsDialog open initialTab={tab()} onClose={close} />}
      </Show>
    </div>
  );
};

/** The picker's page when there is no fort to pick. */
const NoForts: Component<{ message: string; onSettingsClosed: () => void }> = (props) => (
  <div class="fort-picker">
    <PickerHeader onSettingsClosed={props.onSettingsClosed} />
    <p class="fort-picker__message">{props.message}</p>
  </div>
);

const FortPicker: Component = () => {
  const navigate = useNavigate();
  const forts = createMemo(() => fetchForts());
  const reload = () => refresh(forts);
  // Never waited for: one fort that doesn't answer must not hold up the others.
  const [httpWarnings, setHttpWarnings] = createSignal<Record<string, boolean>>({});
  onSettled(() => {
    void loadForts().then((list) => (list.length > 1 ? httpWarningsFor(list).then(setHttpWarnings) : undefined)).catch(() => {});
  });
  const wizard = createMemo(() => wizardNeeded(forts()));
  const restore = createMemo(() => {
    const names = forts().map((f) => f.name);
    return restoreTarget(names.length === 0 && isNativeApp() ? ['default'] : names);
  });

  return (
    <Errored fallback={<NoForts message="The list of forts could not be loaded. Reload to try again." onSettingsClosed={reload} />}>
      <Loading fallback={<LoadingView label="your forts" atOnce />}>
        <Switch fallback={<NoForts message="No forts configured." onSettingsClosed={reload} />}>
          <Match when={wizard()}>
            <OnboardingWizard />
          </Match>
          <Match when={restore()}>
            {(href) => <Redirect href={href()} />}
          </Match>
          <Match when={forts().length > 1}>
            <div class="fort-picker">
              <PickerHeader title="Select a Fort" onSettingsClosed={reload} />
              <void-list dividers aria-label="Select a Fort">
                <For each={forts()}>
                  {(fort) => (
                    <void-list-item
                      interactive
                      ref={voidOn('void-list-item', 'void-click', () => navigate(`/forts/${fort.name}`))}
                    >
                      <span class="fort-picker__fort">
                        <FortIcon fort={fort.name} size={32} />
                        {fort.label ?? fort.name}
                      </span>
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
          <Match when={isNativeApp()}>
            <Redirect href="/forts/default" />
          </Match>
        </Switch>
      </Loading>
    </Errored>
  );
};

export default FortPicker;
