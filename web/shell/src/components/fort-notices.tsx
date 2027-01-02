// SPDX-License-Identifier: Apache-2.0
/**
 * The fort's two opt-in switches, in Settings > Forts and once after the first
 * account is made: checking for updates, and sharing usage counts. They are
 * independent. What the usage switch and its "What gets sent" say is the consent
 * text of version `CONSENT_VERSION`: a change in it needs a new version from Pylon.
 */
import { For, Show, createEffect, createMemo, createSignal, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { AdminApiError } from '../lib/admin-services';
import {
  CONSENT_VERSION, NotOffered, explainReport, getTelemetry, getUpdateNotices, setTelemetry, setUpdateNotices,
  type Destination, type Report, type Telemetry, type UpdateNotices,
} from '../lib/fort-notices';
import { fortLabel, fortState, forts } from '../lib/forts';
import { openExternalUrl } from '../lib/mobile';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';
import LoadingView from './loading-view';

const errorText = (e: unknown) => (e instanceof Error && e.message) || 'Something went wrong.';
const when = (t: Timestamp) => formatHostDate(timestampDate(t), { dateStyle: 'medium', timeStyle: 'short' });

/** One setting of the fort: what Pylon last answered, and changing it. */
interface Setting<T> {
  value: () => T | null;
  error: () => string;
  saving: () => boolean;
  /** The first answer arrived, whatever it was. */
  settled: () => boolean;
  /** It can be turned on here. */
  usable: () => boolean;
  /** There is something to show: it is on, or could be turned on since it was asked for, or that failed. */
  offered: () => boolean;
  set: (on: boolean) => Promise<void>;
}

/** Asks for the setting whenever `fort` names a fort; '' forgets it. */
function createSetting<T extends { destination: Destination | null }>(
  fort: () => string, get: (fort: string) => Promise<T>, put: (fort: string, to: Destination | null) => Promise<T>,
  isOn: (of: T) => boolean, canAgree: (of: T) => boolean = () => true,
): Setting<T> {
  const [value, setValue] = createSignal<{ of: T } | null>(null);
  const [error, setError] = createSignal('');
  const [saving, setSaving] = createSignal(false);
  const [settled, setSettled] = createSignal(false);
  // Only the latest request may answer, and only for the fort it was made for.
  let latest = 0;

  async function load(name: string, mine: number) {
    try {
      const of = await get(name);
      if (mine === latest) setValue({ of });
    } catch (e) {
      if (mine !== latest) return;
      if (e instanceof NotOffered) setValue(null);
      else setError(errorText(e));
    }
    if (mine === latest) setSettled(true);
  }

  async function set(on: boolean) {
    const name = fort();
    const to = on ? value()?.of.destination ?? null : null;
    if (on && !to) return;
    const mine = ++latest;
    setSaving(true);
    try {
      const of = await put(name, to);
      if (mine !== latest) return;
      setValue({ of });
      setError('');
    } catch (e) {
      if (mine !== latest) return;
      // It is never tried again by itself: agreeing to another address takes another click.
      setError(e instanceof AdminApiError && e.status === 409
        ? 'The address changed in the meantime. Check the new one, then turn this on again.'
        : `Could not save: ${errorText(e)}`);
      // The change may have arrived all the same: show what the fort has now.
      const of = await get(name).catch(() => null);
      if (mine !== latest) return;
      if (of) setValue({ of });
    }
    setSaving(false);
  }

  createEffect(fort, (name) => {
    const mine = ++latest;
    setValue(null);
    setError('');
    setSaving(false);
    setSettled(false);
    if (name) void load(name, mine);
  });

  const usable = (v = value()) => v !== null && v.of.destination !== null && canAgree(v.of);
  // Turning it off doesn't take the switch away, also when it can't be turned on again.
  const kept = createMemo<boolean>((before) => {
    const v = value();
    return v !== null && (before === true || isOn(v.of) || usable(v));
  });

  return {
    value: () => (kept() ? value()?.of ?? null : null),
    error,
    saving,
    settled,
    usable: () => usable(),
    offered: () => kept() || error() !== '',
    set,
  };
}

interface FortNotices {
  updates: Setting<UpdateNotices>;
  usage: Setting<Telemetry>;
  offered: () => boolean;
}

function createFortNotices(fort: () => string): FortNotices {
  const updates = createSetting(fort, getUpdateNotices, setUpdateNotices, (n) => n.settings.updateNoticesEnabled);
  const usage = createSetting(
    fort, getTelemetry, setTelemetry, (t) => t.settings.enabled,
    // Pylon takes consent only to its newest version, whose text isn't here.
    (t) => t.settings.availableConsentVersion === CONSENT_VERSION,
  );
  return { updates, usage, offered: () => updates.offered() || usage.offered() };
}

const Switch: Component<{ label: string; on: boolean; disabled: boolean; set: (on: boolean) => Promise<void>; stored: () => boolean }> = (props) => (
  <void-switch
    size="sm"
    aria-label={props.label}
    prop:checked={props.on}
    prop:disabled={props.disabled}
    ref={voidOn('void-switch', 'void-change', (e) => {
      const el = e.currentTarget as HTMLElement & { checked: boolean };
      // After a failure the stored value is unchanged, so no signal fires.
      void props.set(e.detail.checked).then(() => { el.checked = props.stored(); });
    })}
  />
);

const Problem: Component<{ text: string }> = (props) => (
  <Show when={props.text}>
    <void-banner color="error" role="alert">
      <void-banner-description>{props.text}</void-banner-description>
    </void-banner>
  </Show>
);

/** A report in a dialog of its own: its lines, and below them the exact JSON, closed at first. */
const ReportDialog: Component<{ name: string; title: string; note?: string; report: Report; open: boolean; onClose: () => void }> = (props) => {
  let data: HTMLElementTagNameMap['void-collapsible'] | undefined;
  createEffect(() => props.open, (open) => {
    if (open && data) data.open = false;
  });
  return (
    <Portal>
      <void-dialog
        class="fort-report"
        data-report={props.name}
        prop:open={props.open}
        ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) props.onClose(); })}
      >
        <void-dialog-title>{props.title}</void-dialog-title>
        <Show when={props.note}><void-dialog-description>{props.note}</void-dialog-description></Show>
        <void-dialog-body>
          <dl class="fort-report__lines">
            <For each={explainReport(props.report)} keyed={(line) => line.field}>
              {(line) => (
                <div data-field={line().field}>
                  <dt>{line().label}</dt>
                  <dd>{line().value}</dd>
                </div>
              )}
            </For>
          </dl>
          <void-collapsible ref={(el: HTMLElementTagNameMap['void-collapsible']) => (data = el)}>
            <void-collapsible-trigger>Show me the data</void-collapsible-trigger>
            <void-collapsible-content>
              <void-code language="json"><pre><code>{JSON.stringify(props.report, null, 2)}</code></pre></void-code>
            </void-collapsible-content>
          </void-collapsible>
        </void-dialog-body>
      </void-dialog>
    </Portal>
  );
};

/** Opens a report: a link in a row's text, or a row's button. */
const ReportLink: Component<{ text: string; button?: boolean; name: string; title: string; note?: string; report: Report }> = (props) => {
  const [open, setOpen] = createSignal(false);
  return (
    <>
      <Show
        when={props.button}
        fallback={
          <button type="button" class="fort-notices__link" aria-haspopup="dialog" data-open-report={props.name} onClick={() => setOpen(true)}>
            {props.text}
          </button>
        }
      >
        <void-button
          variant="outline" aria-haspopup="dialog" data-open-report={props.name}
          ref={voidOn('void-button', 'void-click', () => setOpen(true))}
        >
          {props.text}
        </void-button>
      </Show>
      <ReportDialog {...props} open={open()} onClose={() => setOpen(false)} />
    </>
  );
};

const UPDATES_LABEL = 'Check for updates & security notices';
const USAGE_LABEL = 'Share weekly usage counts';

const Updates: Component<{ setting: Setting<UpdateNotices> }> = (props) => (
  <section class="fort-notices__group" data-fort-notice="updates">
    <Problem text={props.setting.error()} />
    <Show when={props.setting.value()}>
      {(n) => {
        const s = () => n().settings;
        return (
          <>
            <SettingsGroup label={UPDATES_LABEL}>
              <void-rows>
                <void-row>
                  <void-row-text>
                    <span>{UPDATES_LABEL}</span>
                    <span data-void-type="caption">
                      Checks {n().destination ? `${n().destination!.origin} ` : ''}for new releases. Sends no ID or usage data.
                    </span>
                  </void-row-text>
                  <Switch
                    label={UPDATES_LABEL}
                    on={s().updateNoticesEnabled}
                    disabled={props.setting.saving() || (!props.setting.usable() && !s().updateNoticesEnabled)}
                    set={props.setting.set}
                    stored={() => props.setting.value()?.settings.updateNoticesEnabled ?? false}
                  />
                </void-row>
                <Show when={s().updateNoticesEnabled}>
                  <void-row data-update-notices="found">
                    <void-row-text>
                      <span>{s().latestAvailableVersion ? `Newest release: ${s().latestAvailableVersion}` : 'Newest release: not known yet'}</span>
                      <span data-void-type="caption">
                        {s().lastCheckedAt ? `Last checked ${when(s().lastCheckedAt!)}` : 'Not checked yet'}
                      </span>
                    </void-row-text>
                  </void-row>
                </Show>
                <Show when={s().updateNoticesEnabled && /^https:\/\//i.test(s().securityAdvisoryUrl ?? '') && s().securityAdvisoryUrl}>
                  {(url) => (
                    <void-row data-update-notices="advisory">
                      <void-row-text><span>A security notice affects the version you run</span></void-row-text>
                      <void-button variant="outline">
                        <a href={url()} onClick={(e) => { e.preventDefault(); openExternalUrl(url()); }}>Read the notice</a>
                      </void-button>
                    </void-row>
                  )}
                </Show>
              </void-rows>
            </SettingsGroup>
          </>
        );
      }}
    </Show>
  </section>
);

const Usage: Component<{ setting: Setting<Telemetry> }> = (props) => (
  <section class="fort-notices__group" data-fort-notice="usage">
    <Problem text={props.setting.error()} />
    <Show when={props.setting.value()}>
      {(t) => {
        const s = () => t().settings;
        const outdated = () => s().availableConsentVersion !== CONSENT_VERSION;
        return (
          <>
            <SettingsGroup label={USAGE_LABEL}>
              <void-rows>
                <void-row>
                  <void-row-text>
                    <span>{USAGE_LABEL}</span>
                    <span data-void-type="caption">
                      Sends basic counts{t().destination ? ` to ${t().destination!.origin}` : ''}. No messages, names, or files.
                    </span>
                    <Show when={t().preview}>
                      {(report) => (
                        <ReportLink
                          text="What gets sent"
                          name="preview"
                          title="What gets sent"
                          note={s().previewIsExample ? 'Example values. Nothing is sent while this is off.' : 'Live preview of your next report.'}
                          report={report()}
                        />
                      )}
                    </Show>
                  </void-row-text>
                  <Switch
                    label={USAGE_LABEL}
                    on={s().enabled}
                    disabled={props.setting.saving() || (!props.setting.usable() && !s().enabled)}
                    set={props.setting.set}
                    stored={() => props.setting.value()?.settings.enabled ?? false}
                  />
                </void-row>
                <Show when={s().enabled}>
                  <void-row data-usage="last">
                    <Show when={s().lastSentAt && t().lastSent} fallback={<void-row-text><span>Nothing sent yet.</span></void-row-text>}>
                      <void-row-text><span>Last sent {when(s().lastSentAt!)}</span></void-row-text>
                      <ReportLink
                        button
                        text="View last report"
                        name="last-sent"
                        title="Last sent"
                        note={when(s().lastSentAt!)}
                        report={t().lastSent!}
                      />
                    </Show>
                  </void-row>
                </Show>
              </void-rows>
            </SettingsGroup>
            <Show when={s().enabled && outdated()}>
              <p class="fort-notices__note" data-usage="outdated">
                We've added to this list. You're still sharing only what you agreed to.
              </p>
            </Show>
            <Show when={s().enabled}>
              <p class="fort-notices__note" data-usage="turning-off">
                Turning this off stops future reports and deletes the local ID. Already-sent reports aren't deleted.
              </p>
            </Show>
          </>
        );
      }}
    </Show>
  </section>
);

/** In Settings > Forts, for an admin of the open fort. Nothing when the fort doesn't offer them. */
const FortNoticeSettings: Component<{ fort: string }> = (props) => {
  const notices = createFortNotices(() => props.fort);
  return (
    <Show when={notices.offered()}>
      <section class="fort-notices" data-fort-notice-settings>
        <h3>{forts().length > 1 ? `Updates & usage · ${fortLabel(props.fort)}` : 'Updates & usage'}</h3>
        <Updates setting={notices.updates} />
        <Usage setting={notices.usage} />
      </section>
    </Show>
  );
};

/**
 * Asked once, right after the first account is made. Both switches start off,
 * and leaving them off is an answer: nothing asks again. Only what can be turned
 * on is asked, and a fort with neither goes straight on.
 */
export const FortNoticeSetup: Component<{ fort: string; onDone: () => void }> = (props) => {
  const notices = createFortNotices(() => props.fort);
  const settled = () => notices.updates.settled() && notices.usage.settled();
  const usable = () => notices.updates.usable() || notices.usage.usable();
  const saving = () => notices.updates.saving() || notices.usage.saving();
  createEffect(() => settled() && !usable(), (skip) => { if (skip) props.onDone(); });
  return (
    <Show when={settled() && usable()} fallback={
      // The bar above says when the fort can't be reached, with "Try again".
      <LoadingView label={fortLabel(props.fort)} atOnce slowNotice={fortState(props.fort) !== 'unreachable'} />
    }>
      <div class="fort-notices fort-notices--setup" data-fort-notice-setup>
        <h1>Before you start</h1>
        <p>
          {notices.updates.usable() && notices.usage.usable()
            ? 'Both are off by default. Change them anytime in Settings.'
            : 'Off by default. Change it anytime in Settings.'}
        </p>
        <Show when={notices.updates.usable()}><Updates setting={notices.updates} /></Show>
        <Show when={notices.usage.usable()}><Usage setting={notices.usage} /></Show>
        <void-button
          variant="filled"
          prop:disabled={saving()}
          ref={voidOn('void-button', 'void-click', () => { if (!saving()) props.onDone(); })}
        >
          Continue
        </void-button>
      </div>
    </Show>
  );
};

export default FortNoticeSettings;
