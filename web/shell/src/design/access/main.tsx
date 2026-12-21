// SPDX-License-Identifier: Apache-2.0
/**
 * Design mock-up of Settings > Access (wi_5cbcdbc2). Dev server only: open
 * /design-access.html. The production build has one entry (index.html), so none
 * of this ships. Query: screen=access|editor|bundles, option=a|b|c,
 * service=<id>, theme=dark|light, bare (hides the mock-up's own bar).
 */
import 'virtual:uno.css';
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '../../global.css';
import './access.css';
import { createSignal, Show } from 'solid-js';
import { render } from '@solidjs/web';
import { voidOn } from '../../lib/void-events';
import { installTheme } from '../../stores/theme-knobs';
import type { ServiceId } from './data';
import { service } from './model';
import { AccessSettings, BundlesPage, EditorPage, type Option } from './screens';

const query = new URLSearchParams(location.search);
const root = document.documentElement;
root.dataset.theme = query.get('theme') === 'light' ? 'light' : 'dark';
installTheme(null);

const Mockup = () => {
  const [screen, setScreen] = createSignal(query.get('screen') ?? 'access');
  const [option, setOption] = createSignal((query.get('option') ?? 'a') as Option);
  const [theme, setTheme] = createSignal(root.dataset.theme!);
  const [current, setCurrent] = createSignal((query.get('service') ?? 'sharkfin') as ServiceId);
  const [bundle, setBundle] = createSignal('contributor');
  const openBundle = (id: string) => { setBundle(id); setScreen('bundles'); };
  return (
    <div class="access-mock">
      <Show when={!query.has('bare')}>
        <div class="mock-bar">
          <void-segmented-control
            size="sm" aria-label="Editor layout" prop:value={option()}
            ref={voidOn('void-segmented-control', 'void-change', (e) => {
              setOption(e.detail.value as Option);
              setScreen('editor');
            })}
          >
            <void-segmented-control-item value="a">A: table</void-segmented-control-item>
            <void-segmented-control-item value="b">B: matrix</void-segmented-control-item>
            <void-segmented-control-item value="c">C: by person</void-segmented-control-item>
          </void-segmented-control>
          <void-segmented-control
            size="sm" aria-label="Colour scheme" prop:value={theme()}
            ref={voidOn('void-segmented-control', 'void-change', (e) => {
              setTheme(e.detail.value);
              root.dataset.theme = e.detail.value;
            })}
          >
            <void-segmented-control-item value="dark">Dark</void-segmented-control-item>
            <void-segmented-control-item value="light">Light</void-segmented-control-item>
          </void-segmented-control>
        </div>
      </Show>
      <main class="mock-page">
        <Show when={screen() === 'access'}>
          <AccessSettings
            onOpen={(id) => { setCurrent(id); setScreen('editor'); }}
            onBundles={() => openBundle('contributor')}
          />
        </Show>
        <Show when={screen() === 'editor'}>
          <EditorPage service={service(current())} option={option()} onBack={() => setScreen('access')} onBundle={openBundle} />
        </Show>
        <Show when={screen() === 'bundles'}>
          <BundlesPage initial={bundle()} onBack={() => setScreen('access')} />
        </Show>
      </main>
    </div>
  );
};

render(() => <Mockup />, document.getElementById('app')!);
