// SPDX-License-Identifier: Apache-2.0
/**
 * The example screens of a workflow. Everything here is a picture made of text:
 * there is no control, link, image or form in it, and it loads nothing. The
 * same drawing as in Armory.
 */
import { For, Show, createSignal, untrack, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { WorkflowBundle, WorkflowContentBlock, WorkflowPreviewExample, WorkflowPreviewField, WorkflowPreviewScreen } from '@workfort/proto';

function valueText({ value }: WorkflowPreviewField): string {
  switch (value.case) {
    case 'textList':
      return value.value.items.join(', ');
    case 'boolean':
      return value.value ? 'Yes' : 'No';
    case undefined:
      return '';
    default:
      return value.value;
  }
}

const fieldOf = (item: WorkflowPreviewExample, key: string) => item.fields.find((field) => field.key === key);
const labelOf = (bundle: WorkflowBundle, key: string) => bundle.uiConfig?.fieldHints.find((hint) => hint.key === key)?.label || key;
const stepOf = (bundle: WorkflowBundle, key: string) => bundle.steps.find((step) => step.key === key)?.name ?? key;

interface ItemProps {
  bundle: WorkflowBundle;
  item: WorkflowPreviewExample;
}

const Chips: Component<{ item: WorkflowPreviewExample; children?: JSX.Element }> = (props) => (
  <span class="workflow-screen__chips">
    <Show when={props.item.priority}>
      <span class={['workflow-screen__chip', { 'workflow-screen__chip--strong': ['high', 'critical'].includes(props.item.priority) }]}>{props.item.priority}</span>
    </Show>
    <For each={props.item.tags}>{(tag) => <span class="workflow-screen__chip workflow-screen__chip--tag">{tag}</span>}</For>
    {props.children}
  </span>
);

/** An item in a list or on a board, with the details that its cards show. */
const Summary: Component<ItemProps> = (props) => {
  const details = () => {
    const shown = (props.bundle.uiConfig?.cardFields ?? []).filter((key) => key !== 'priority');
    return props.item.fields.filter(({ key, value }) => value.case !== 'textList' && (!shown.length || shown.includes(key))).slice(0, 3);
  };
  return (
    <>
      <strong>{props.item.title}</strong>
      <Chips item={props.item}>
        <For each={details()}>{(field) => <span class="workflow-screen__muted">{labelOf(props.bundle, field.key)}: {valueText(field)}</span>}</For>
      </Chips>
    </>
  );
};

const Pair: Component<{ label: string; value: string }> = (props) => (
  <div class="workflow-screen__stack">
    <span class="workflow-screen__muted">{props.label}</span>
    <span class="workflow-screen__text">{props.value}</span>
  </div>
);

const Entry: Component<{ label: string; value: string }> = (props) => (
  <div class="workflow-screen__stack">
    <span class="workflow-screen__muted">{props.label}</span>
    <span class="workflow-screen__field workflow-screen__text">{props.value}</span>
  </div>
);

const Block: Component<ItemProps & { block: WorkflowContentBlock }> = (props) => {
  // A bundle never changes while it is shown.
  const { bundle, item, block } = untrack(() => ({ bundle: props.bundle, item: props.item, block: props.block }));
  const field = fieldOf(item, block.field);
  const value = field ? valueText(field) : '';
  const titled = (content: JSX.Element) => (
    <div class="workflow-screen__stack">
      <Show when={block.label || block.field}><strong>{block.label || labelOf(bundle, block.field)}</strong></Show>
      {content}
    </div>
  );
  switch (block.type) {
    case 'facts':
      return (
        <div class="workflow-screen__facts">
          <For each={block.fields.flatMap((name) => fieldOf(item, name) ?? [])}>{(found) => <Pair label={labelOf(bundle, found.key)} value={valueText(found)} />}</For>
        </div>
      );
    case 'text':
      return block.text || value ? titled(<span class="workflow-screen__text">{block.text || value}</span>) : null;
    case 'checklist':
      return field?.value.case === 'textList'
        ? titled(<For each={field.value.value.items}>{(entry) => <span class="workflow-screen__check"><span class="workflow-screen__tick" />{entry}</span>}</For>)
        : null;
    case 'progress': {
      const percent = Math.min(100, Math.max(0, Number(value) || 0));
      return value
        ? titled(<><span class="workflow-screen__progress"><span style={{ width: `${percent}%` }} /></span><span class="workflow-screen__muted">{value}%</span></>)
        : null;
    }
    case 'links':
      return titled(<For each={block.links}>{(link) => <span>{link.label} <span class="workflow-screen__muted">{new URL(link.url).host}</span></span>}</For>);
    case 'response':
      return titled(<span class="workflow-screen__field workflow-screen__text">{value}</span>);
    default:
      return null;
  }
};

const List: Component<{ bundle: WorkflowBundle; items: WorkflowPreviewExample[] }> = (props) => (
  <div>
    <For each={props.items}>
      {(item) => (
        <div class="workflow-screen__row">
          <div class="workflow-screen__stack"><Summary bundle={props.bundle} item={item} /></div>
          <span class="workflow-screen__state">{stepOf(props.bundle, item.step)}</span>
        </div>
      )}
    </For>
  </div>
);

const Board: Component<{ bundle: WorkflowBundle; items: WorkflowPreviewExample[] }> = (props) => (
  <div class="workflow-screen__board">
    <For each={props.bundle.steps}>
      {(step) => {
        const here = () => props.items.filter((item) => item.step === step.key);
        return (
          <div class="workflow-screen__column">
            <span class="workflow-screen__head"><span>{step.name}</span><span class="workflow-screen__muted">{here().length}</span></span>
            <For each={here()}>{(item) => <div class="workflow-screen__card"><Summary bundle={props.bundle} item={item} /></div>}</For>
          </div>
        );
      }}
    </For>
  </div>
);

const Item: Component<ItemProps> = (props) => {
  const blocks = () => props.bundle.uiConfig?.contentBlocks ?? [];
  const others = () => {
    const placed = new Set(blocks().flatMap(({ field, fields }) => [field, ...fields]));
    return props.item.fields.filter(({ key }) => !placed.has(key));
  };
  return (
    <div class="workflow-screen__parts">
      <span class="workflow-screen__title">{props.item.title}</span>
      <span class="workflow-screen__chips"><span class="workflow-screen__state">{stepOf(props.bundle, props.item.step)}</span><Chips item={props.item} /></span>
      <Show when={props.item.description}><span class="workflow-screen__text">{props.item.description}</span></Show>
      <Show when={others().length > 0}>
        <div class="workflow-screen__facts">
          <For each={others()}>{(field) => <Pair label={labelOf(props.bundle, field.key)} value={valueText(field)} />}</For>
        </div>
      </Show>
      <For each={blocks()}>{(block) => <Block bundle={props.bundle} item={props.item} block={block} />}</For>
    </div>
  );
};

const Form: Component<ItemProps> = (props) => (
  <div class="workflow-screen__parts workflow-screen__parts--form">
    <Entry label="Title" value={props.item.title} />
    <Show when={props.item.description}><Entry label="Description" value={props.item.description} /></Show>
    <For each={props.bundle.uiConfig?.fieldHints ?? []}>
      {({ key, label }) => {
        const value = () => { const field = fieldOf(props.item, key); return field ? valueText(field) : ''; };
        return <Entry label={label || key} value={value()} />;
      }}
    </For>
  </div>
);

/** One screen, as large as its place. Nothing in it can be used, also not with a keyboard. */
const Screen: Component<{ bundle: WorkflowBundle; screen: WorkflowPreviewScreen }> = (props) => (
  <span class="workflow-screen" inert>
    <span class="workflow-screen__head workflow-screen__bar">
      <span class="workflow-screen__title">{props.bundle.name}</span>
      <span class="workflow-screen__muted">{props.screen.name}</span>
    </span>
    <Show when={props.screen.kind === 'list'}><List bundle={props.bundle} items={props.screen.items} /></Show>
    <Show when={props.screen.kind === 'board'}><Board bundle={props.bundle} items={props.screen.items} /></Show>
    <Show when={props.screen.kind === 'item' && props.screen.items[0]}>{(item) => <Item bundle={props.bundle} item={item()} />}</Show>
    <Show when={props.screen.kind === 'form' && props.screen.items[0]}>{(item) => <Form bundle={props.bundle} item={item()} />}</Show>
  </span>
);

/** The chosen screen, and below it all of them to choose from. */
const WorkflowPreview: Component<{ bundle: WorkflowBundle }> = (props) => {
  const [selected, setSelected] = createSignal(0);
  const screens = () => props.bundle.previewScreens;
  return (
    <Show when={screens()[selected()] ?? screens()[0]}>
      {(screen) => (
        <div data-workflow-preview>
          <div class="workflow-preview__frame" role="img" aria-label={screen().name} data-screen={screen().name}>
            <Screen bundle={props.bundle} screen={screen()} />
          </div>
          <Show when={screens().length > 1}>
            <div class="workflow-preview__thumbs">
              <For each={screens()}>
                {(item, i) => (
                  <button type="button" class="workflow-preview__thumb" aria-pressed={screen() === item ? 'true' : 'false'} onClick={() => setSelected(i())}>
                    <span class="workflow-preview__picture" aria-hidden="true"><Screen bundle={props.bundle} screen={item} /></span>
                    <span class="workflow-preview__name">{item.name}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
};

export default WorkflowPreview;
