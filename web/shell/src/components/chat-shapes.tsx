// SPDX-License-Identifier: Apache-2.0
/**
 * Grey shapes like Chat's sidebar, messages and message box, for while its code loads.
 * Chat draws the same ones until its first messages are there, and its real rows then take
 * the same places. Their sizes are Chat's own (`web/src/styles/chat.css` in Sharkfin), so
 * change them together with it. They are no `void-skeleton`: that one takes its grey from
 * what is behind it, and is almost invisible on the black page beside the sidebar.
 */
import { For, onSettled, type Component } from 'solid-js';

/** Widths of each message's name and text. A text is never wider than its column. */
const MESSAGES: readonly (readonly [name: number, text: number])[] = [
  [86, 537], [43, 182], [78, 356], [78, 458], [43, 364], [86, 135], [86, 316],
];
const PAGES = [111, 102, 84];
const CHANNELS = [93, 165, 102, 84, 102];
const FOOTER = [75, 93];

const Bar: Component<{ width: number }> = (props) => (
  <div class="chat-shapes__shape" style={{ height: '12px', 'max-width': '100%', width: `${props.width}px` }} />
);

/** All shapes pulse together, also with those that Chat shows next: each counts from the start of the page. */
function pulseTogether(): (el: HTMLElement) => void {
  let root: HTMLElement | undefined;
  onSettled(() => {
    for (const animation of root?.getAnimations?.({ subtree: true }) ?? []) animation.startTime = 0;
  });
  return (el) => {
    root = el;
  };
}

const Rows: Component<{ widths: readonly number[] }> = (props) => (
  <For each={props.widths}>
    {(width) => (
      <div class="chat-shapes__row">
        <div class="chat-shapes__shape" style={{ width: '15px', height: '15px' }} />
        <Bar width={width} />
      </div>
    )}
  </For>
);

const Buttons: Component = () => (
  <div class="chat-shapes__buttons">
    <span><div class="chat-shapes__shape" style={{ width: '16px', height: '16px' }} /></span>
    <span><div class="chat-shapes__shape" style={{ width: '16px', height: '16px' }} /></span>
  </div>
);

/** Chat's page: the channel's name, messages and the message box. */
export const ChatShapes: Component = () => (
  <div class="chat-shapes" ref={pulseTogether()}>
    <div class="chat-shapes__header">
      <Bar width={84} />
      <Buttons />
    </div>
    <void-divider />
    <div class="chat-shapes__messages">
      <For each={MESSAGES}>
        {([name, text]) => (
          <div class="chat-shapes__message">
            <div class="chat-shapes__shape chat-shapes__avatar" />
            <div class="chat-shapes__body">
              <div class="chat-shapes__name"><Bar width={name} /><Bar width={54} /></div>
              <div class="chat-shapes__text"><Bar width={text} /></div>
            </div>
          </div>
        )}
      </For>
    </div>
    <div class="chat-shapes__composer"><div /></div>
  </div>
);

/** Chat's sidebar. */
export const ChatSidebarShapes: Component = () => (
  <div class="chat-shapes-sidebar" aria-hidden="true" data-chat-sidebar-shapes ref={pulseTogether()}>
    <Buttons />
    <div class="chat-shapes-sidebar__filter" />
    <div class="chat-shapes-sidebar__pages"><Rows widths={PAGES} /></div>
    <div class="chat-shapes-sidebar__tabs">
      <div><Bar width={70} /></div>
      <div><Bar width={36} /></div>
    </div>
    <div class="chat-shapes-sidebar__channels"><Rows widths={CHANNELS} /></div>
    <div class="chat-shapes-sidebar__footer"><Rows widths={FOOTER} /></div>
  </div>
);
