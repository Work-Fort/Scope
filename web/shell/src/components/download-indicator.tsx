import { For, Show, createMemo, type Accessor, type Component } from 'solid-js';
import { overallPercent, percent, progressText } from '../lib/download-format';
import { isTauriDesktop, type MediaDownload } from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import {
  cancelDownload,
  clearEndedDownloads,
  dismissDownload,
  downloads,
  retryDownload,
  revealDownload,
} from '../stores/downloads';

function statusText(d: MediaDownload): string {
  switch (d.state) {
    case 'running':
      return progressText(d);
    case 'finished':
      // iOS: the app's own folder in the Files app.
      return isTauriDesktop() ? 'Saved to Downloads' : 'Saved to Files';
    case 'failed':
      return d.reason ? `Download failed: ${d.reason}` : 'Download failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

const Item: Component<{ download: Accessor<MediaDownload> }> = (props) => {
  const d = () => props.download();
  const name = () => d().name ?? 'Downloading file';
  const action = (label: string, run: (id: number) => unknown) => (
    <void-button
      variant="outline"
      size="sm"
      aria-label={`${label}: ${name()}`}
      ref={voidOn('void-button', 'void-click', () => void run(d().id))}
    >
      {label}
    </void-button>
  );
  return (
    <div class={`download-item download-item--${d().state}`} role="listitem">
      <div class="download-item__name" title={d().path ?? name()}>{name()}</div>
      <Show when={d().state === 'running'}>
        <void-progress
          size="sm"
          prop:indeterminate={percent(d().downloaded, d().total) === null}
          prop:value={percent(d().downloaded, d().total) ?? 0}
          aria-label={`Progress of ${name()}`}
        />
      </Show>
      <div class="download-item__status">{statusText(d())}</div>
      <div class="download-item__actions">
        <Show when={d().state === 'running'}>{action('Cancel', cancelDownload)}</Show>
        <Show when={d().state === 'finished' && isTauriDesktop()}>{action('Show in folder', revealDownload)}</Show>
        <Show when={d().state === 'failed' && d().retryable}>{action('Retry', retryDownload)}</Show>
        <Show when={d().state !== 'running'}>{action('Dismiss', dismissDownload)}</Show>
      </div>
    </div>
  );
};

/** Top bar: the desktop and iOS app's downloads. Nothing at all while there are none. */
const DownloadIndicator: Component = () => {
  const some = createMemo(() => downloads().length > 0);
  const running = createMemo(() => downloads().filter((d) => d.state === 'running').length);
  const failed = createMemo(() => downloads().filter((d) => d.state === 'failed').length);
  const overall = createMemo(() => overallPercent(downloads()));

  const label = () => {
    if (running() > 0) {
      const done = overall() === null ? '' : `, ${overall()}%`;
      return `Downloads (${running()} running${done})`;
    }
    return failed() > 0 ? `Downloads (${failed()} failed)` : 'Downloads';
  };

  return (
    <Show when={some()}>
      <void-popover side="bottom" align="end">
        <void-popover-trigger>
          <void-button variant="ghost" class="download-indicator" aria-label={label()}>
            <svg class="download-indicator__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 3v12" />
              <path d="M7 10l5 5 5-5" />
              <path d="M4 20h16" />
            </svg>
            <Show when={running() > 0}>
              <void-badge color="info" size="sm">{overall() === null ? '…' : `${overall()}%`}</void-badge>
            </Show>
            <Show when={running() === 0 && failed() > 0}>
              <void-badge color="error" size="sm">{failed()}</void-badge>
            </Show>
          </void-button>
        </void-popover-trigger>
        <void-popover-content class="downloads-dropdown">
          <div class="downloads-dropdown__header">
            <span>Downloads</span>
            <Show when={running() < downloads().length}>
              <void-button
                variant="ghost"
                size="sm"
                ref={voidOn('void-button', 'void-click', () => void clearEndedDownloads())}
              >
                Clear finished
              </void-button>
            </Show>
          </div>
          <div role="list" aria-label="Downloads">
            <For each={downloads()} keyed={(d) => d.id}>
              {(d) => <Item download={d} />}
            </For>
          </div>
        </void-popover-content>
      </void-popover>
    </Show>
  );
};

export default DownloadIndicator;
