// SPDX-License-Identifier: Apache-2.0
import { For, Show, createMemo, type Component } from 'solid-js';
import { paint, type PaintedPiece, type Span } from './highlight';
import { blocks, type RevealMode } from './reveal';

/** `Plain` for long texts, in blocks that are only laid out when in view. `spans` add colours, never text. */
export const Block: Component<{ text: string; mode: RevealMode; label: string; spans?: Span[] | null }> = (props) => {
  const plain = createMemo(() => blocks(props.text, props.mode));
  const painted = createMemo(() => (props.spans ? paint(plain(), props.spans) : null));
  return (
    <div class="sudo-block" role="region" aria-label={props.label} tabindex="0">
      <Show when={props.text} fallback={<span class="sudo-muted">(empty)</span>}>
        <For each={plain()}>
          {(block, i) => (
            // The chunks stay when the colours come, so nothing scrolls.
            <div class="sudo-chunk">
              <For each={(painted()?.[i()] ?? block) as PaintedPiece[]}>
                {(p) =>
                  p.hidden ? (
                    <mark class="sudo-hidden">{p.text}</mark>
                  ) : p.kind ? (
                    <span class={`void-tok-${p.kind}`}>{p.text}</span>
                  ) : (
                    <>{p.text}</>
                  )
                }
              </For>
            </div>
          )}
        </For>
      </Show>
    </div>
  );
};
