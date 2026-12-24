// SPDX-License-Identifier: Apache-2.0
/** The permission editor of one service. The Access page and apps that embed it both use this. */
import { createMemo, createSignal, For, Show, type Component } from 'solid-js';
import { voidOn } from '../lib/void-events';
import { replacePolicy, validatePolicy } from './api';
import { Checker } from './checker';
import { AddDialog, ReviewDialog, WhereDialog } from './dialogs';
import { History } from './history';
import { entriesOf, entryId, placeOf, type Entry } from './model';
import { Banner, Button, ChangeBar } from './parts';
import { PeopleEditor } from './people';
import { createPolicyState } from './state';

export interface EditorProps {
  fort: string;
  /** URL prefix of the service's policy contract. */
  base: string;
  /** The service's name for people. */
  label: string;
  /** Opens a Hive bundle. Without it, bundles have no link. */
  onOpenBundle?: (name: string) => void;
}

export const PermissionEditor: Component<EditorProps> = (props) => {
  const state = createPolicyState(() => ({ fort: props.fort, base: props.base, label: props.label }));
  const [tab, setTab] = createSignal('access');
  const [adding, setAdding] = createSignal<string | null>(null);
  const [limiting, setLimiting] = createSignal<Entry | null>(null);
  const [review, setReview] = createSignal(false);
  const editable = () => !!state.loaded() && !state.loaded()!.lock;
  const revision = () => state.loaded()?.revision?.revision;
  const saved = createMemo(() => {
    const [now, world] = [state.loaded(), state.world()];
    return new Set(now && world ? entriesOf(now.policy).map((e) => entryId({ ...e, holder: world.holder(e.holder).id })) : []);
  });
  const done = () => { state.discard(); state.reload(); };
  return (
    <div class="access-editor">
      <Show when={state.error()}>
        {(e) => (
          <div class="stack">
            <Banner color={e().noAccess ? 'warning' : 'error'}>
              {e().noAccess ? `You don’t have permission to see who has access to ${props.label}.` : e().message}
            </Banner>
            <Show when={!e().noAccess}><div><Button onPress={state.reload}>Try again</Button></div></Show>
          </div>
        )}
      </Show>
      <Show when={!state.error() && !state.world()}>
        <void-skeleton shape="rectangular" style="width: 100%; height: 20rem;" aria-label="Loading" />
      </Show>
      <Show when={state.world()}>
        {(world) => (
          <>
            <Show when={state.loaded()!.lock}>{(text) => <Banner>{text()}</Banner>}</Show>
            <For each={state.loaded()!.gaps}>{(text) => <Banner color="warning">{text}</Banner>}</For>
            <void-tabs variant="underline" prop:value={tab()} ref={voidOn('void-tabs', 'void-change', (e) => {
              if (e.target === e.currentTarget) setTab(e.detail.value);
            })}>
              <void-tabs-list>
                <void-tabs-trigger value="access">Access</void-tabs-trigger>
                <void-tabs-trigger value="check">Who can do this?</void-tabs-trigger>
                <void-tabs-trigger value="history">History</void-tabs-trigger>
              </void-tabs-list>
              <void-tabs-content value="access">
                <PeopleEditor
                  world={world()} saved={saved()} editable={editable()} onOpenBundle={props.onOpenBundle}
                  onAdd={setAdding} onLimit={(x) => setLimiting(x)} onChange={state.change}
                />
              </void-tabs-content>
              {/* Built when first shown: each works through everyone, or asks the service. */}
              <void-tabs-content value="check">
                <Show when={tab() === 'check' && world().service.capabilities.length}>
                  <Checker world={world()} unsaved={state.count() > 0} />
                </Show>
              </void-tabs-content>
              <void-tabs-content value="history">
                <Show when={tab() === 'history'}>
                  <History
                    base={props.base} world={world()} saved={state.loaded()!.policy} revision={revision()} editable={editable()}
                    unsaved={state.count()} onSaved={done} onReload={state.reload}
                  />
                </Show>
              </void-tabs-content>
            </void-tabs>
            <ChangeBar count={state.count()} onDiscard={state.discard} onReview={() => setReview(true)} />
            <Show when={adding() !== null}>
              <AddDialog world={world()} who={adding()!} takesBundles={state.loaded()!.takesBundles} onChange={state.change} onClose={() => setAdding(null)} />
            </Show>
            <Show when={limiting()}>
              {(entry) => <WhereDialog world={world()} entry={entry()} onChange={state.change} onClose={() => setLimiting(null)} />}
            </Show>
            <Show when={review()}>
              <ReviewDialog
                title={`Review changes to ${props.label}`} action="Save changes" back="Keep editing" hasNote
                groups={state.changes()} onClose={() => setReview(false)} onReload={state.reload}
                check={() => validatePolicy(props.base, world().policy)}
                place={(path) => placeOf(world(), world().policy, path)}
                onSave={async (note) => {
                  const answer = await replacePolicy(props.base, world().policy, revision(), note);
                  if (!answer.saved) return { report: answer.report };
                  done();
                  return undefined;
                }}
              />
            </Show>
          </>
        )}
      </Show>
    </div>
  );
};
