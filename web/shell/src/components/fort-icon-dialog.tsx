// SPDX-License-Identifier: Apache-2.0
import { For, Show, createEffect, createSignal, onCleanup, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { MAX_ZOOM, centered, cutOut, draw, fit, isPicture, move, type Crop } from '../lib/crop';
import { saveFortIcon } from '../lib/fort-icon';
import { fortLabel } from '../lib/forts';
import { voidOn } from '../lib/void-events';
import { Button } from '../access/parts';

const WRONG_TYPE = "This file type doesn't work. Use PNG, JPEG or WebP.";
const UNREADABLE = "This picture can't be opened. Choose another one.";

/** The square that is cut out, in CSS pixels. */
const STAGE = 260;
/** Where people see the icon, and how large. */
const PREVIEWS = [
  { size: 72, label: 'Loading screen' },
  { size: 40, label: 'Settings' },
  { size: 24, label: 'Menu' },
  { size: 16, label: 'Smallest size' },
];
/** Parts of the square that an arrow key moves the picture by. */
const KEY_STEP = 0.02;
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/**
 * Cuts the chosen file to a square and saves it as the fort's icon. It is open while there
 * is a file, and stays open when that one can't be used.
 */
const FortIconDialog: Component<{ fort: string; file: File | null; onChoose: () => void; onClose: () => void }> = (props) => {
  const [picture, setPicture] = createSignal<ImageBitmap | null>(null);
  const [crop, setCrop] = createSignal<Crop>({ x: 0, y: 0, zoom: 1 });
  const [error, setError] = createSignal('');
  const [saving, setSaving] = createSignal(false);
  // Only the file chosen last counts, and none once the window is closed.
  let latest = 0;
  let held: ImageBitmap | null = null;
  const hold = (next: ImageBitmap | null) => {
    held?.close();
    held = next;
    setPicture(next);
  };

  async function open(file: File) {
    const mine = ++latest;
    setError('');
    let next: ImageBitmap | null = null;
    let problem = WRONG_TYPE;
    try {
      if (await isPicture(file)) {
        problem = UNREADABLE;
        next = await createImageBitmap(file);
      }
    } catch {
      // The problem says it.
    }
    if (mine !== latest) return next?.close();
    // The picture from before stays when this one can't be used.
    if (!next) return void setError(problem);
    setCrop(centered(next));
    hold(next);
  }
  createEffect(() => props.file, (file) => {
    if (file) return void open(file);
    latest += 1;
    setError('');
    hold(null);
  });
  onCleanup(() => {
    latest += 1;
    held?.close();
  });

  const canvases = new Set<HTMLCanvasElement>();
  const canvas = (el: HTMLCanvasElement) => {
    canvases.add(el);
    if (held) draw(el, held, crop());
  };
  createEffect(() => [picture(), crop()] as const, ([of, at]) => {
    if (!of) return canvases.clear();
    for (const el of canvases) draw(el, of, at);
  });

  const change = (next: (of: ImageBitmap, now: Crop) => Crop) => {
    const of = picture();
    if (of && !saving()) setCrop((now) => next(of, now));
  };
  const zoomTo = (zoom: (now: number) => number) => change((of, now) => fit(of, { ...now, zoom: zoom(now.zoom) }));

  /** The fingers or the mouse button that are down. */
  const down = new Map<number, { x: number; y: number }>();
  const apart = () => {
    const [a, b] = [...down.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  const press = (e: PointerEvent & { currentTarget: HTMLElement }) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const drag = (e: PointerEvent & { currentTarget: HTMLElement }) => {
    const from = down.get(e.pointerId);
    if (!from) return;
    const before = down.size === 2 ? apart() : 0;
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const width = e.currentTarget.clientWidth || STAGE;
    // Each of two fingers moves the middle between them by half.
    const part = width * down.size;
    change((of, now) => move(of, now, (e.clientX - from.x) / part, (e.clientY - from.y) / part));
    if (before > 0) {
      const by = apart() / before;
      zoomTo((zoom) => zoom * by);
    }
  };
  const release = (e: PointerEvent) => void down.delete(e.pointerId);
  const wheel = (e: WheelEvent) => {
    e.preventDefault();
    zoomTo((zoom) => zoom * Math.exp(-e.deltaY / 500));
  };
  const key = (e: KeyboardEvent) => {
    const to = ARROWS[e.key];
    if (!to) return;
    e.preventDefault();
    change((of, now) => move(of, now, to[0] * KEY_STEP, to[1] * KEY_STEP));
  };

  async function save() {
    const of = picture();
    if (!of || saving()) return;
    const mine = latest;
    setSaving(true);
    setError('');
    try {
      await saveFortIcon(props.fort, await cutOut(of, crop()));
      if (mine === latest) props.onClose();
    } catch (e) {
      if (mine === latest) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Portal>
      <void-dialog size="lg" class="icon-crop-dialog" data-dialog="fort-icon" prop:open={props.file !== null} ref={voidOn('void-dialog', 'void-close', () => props.onClose())}>
        <void-dialog-title>Icon of {fortLabel(props.fort)}</void-dialog-title>
        <void-dialog-body>
          <div class="icon-crop">
            <Show when={error()}>
              <void-alert color="error" role="alert"><void-alert-description>{error()}</void-alert-description></void-alert>
            </Show>
            <div class="icon-crop__parts">
              <Show when={picture()}>
                <div class="icon-crop__stage">
                  <div
                    class="icon-crop__picture"
                    role="group"
                    aria-label="Move the picture with the arrow keys"
                    tabindex="0"
                    onPointerDown={press}
                    onPointerMove={drag}
                    onPointerUp={release}
                    onPointerCancel={release}
                    onKeyDown={key}
                    ref={(el) => el.addEventListener('wheel', wheel, { passive: false })}
                  >
                    <canvas width={STAGE * 2} height={STAGE * 2} ref={canvas} />
                  </div>
                  <div class="icon-crop__zoom">
                    <span aria-hidden="true">Zoom</span>
                    <void-slider
                      aria-label="Zoom"
                      prop:min={1}
                      prop:max={MAX_ZOOM}
                      prop:step={0.01}
                      prop:value={crop().zoom}
                      ref={voidOn('void-slider', 'void-input', (e) => { const to = e.detail.value; zoomTo(() => to); })}
                    />
                  </div>
                </div>
              </Show>
              <div class="icon-crop__side">
                <Show when={picture()}>
                  <ul class="icon-crop__previews">
                    <For each={PREVIEWS}>
                      {(p) => (
                        <li>
                          <span class="icon-crop__preview">
                            <span class="fort-icon" style={{ width: `${p.size}px`, height: `${p.size}px` }}>
                              <canvas width={p.size * 2} height={p.size * 2} ref={canvas} />
                            </span>
                          </span>
                          <span>{p.label}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
                <Button disabled={saving()} onPress={() => props.onChoose()}>Choose another picture…</Button>
              </div>
            </div>
            <p class="icon-crop__note">
              PNG, JPEG or WebP. Best with 512 by 512 pixels or more. WorkFort makes all sizes from 16 to 512 pixels.
            </p>
          </div>
        </void-dialog-body>
        <void-dialog-actions>
          <Button onPress={() => props.onClose()}>Cancel</Button>
          <void-button
            variant="filled"
            data-action="save-icon"
            prop:disabled={!picture() || saving()}
            ref={voidOn('void-button', 'void-click', () => void save())}
          >
            Save
          </void-button>
        </void-dialog-actions>
      </void-dialog>
    </Portal>
  );
};

export default FortIconDialog;
