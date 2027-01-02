// SPDX-License-Identifier: Apache-2.0
/**
 * The security check on an app's page: its result, the warning, and what was
 * found. The words are the approved design's (#workfort-design#1148). What a
 * source or a scanner wrote is only ever shown as plain text.
 */
import { For, Show, type Component } from 'solid-js';
import type { CatalogSecurityScan } from '@workfort/proto';
import { RESULT_TEXT, foundItem, installsPaused, securityResult, type FoundItem, type SecurityResult, type Weight } from '../lib/security-check';
import { formatHostDate, isSameHostDay } from '../lib/time-zone';

export const PAUSED_TITLE = 'Adding is paused';
export const PAUSED_TEXT = 'A serious problem was found in this version. You can add it again when it is fixed.';
const IN_FORT_TEXT = 'It is in your Fort. Nothing was removed or turned off there, so please take a look.';

const TONE: Readonly<Record<SecurityResult, 'good' | 'bad' | 'warn' | 'none'>> = {
  passed: 'good', notes: 'good', problem: 'bad', allowed: 'warn', unfinished: 'none', unchecked: 'none',
};
const MARK = { good: 'm9 12 2 2 4-4', bad: 'M12 8v4M12 16h.01', warn: 'M12 8v4M12 16h.01', none: 'M9 12h6' } as const;

/** The result with its shield. Only a pass is green. */
export const SecurityResultLabel: Component<{ scan?: CatalogSecurityScan }> = (props) => {
  const result = () => securityResult(props.scan);
  return (
    <span class={`security-check__result security-check__result--${TONE[result()]}`} data-security-result={result()}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        <path d={MARK[TONE[result()]]} />
      </svg>
      {RESULT_TEXT[result()]}
    </span>
  );
};

/** `Today, 2:15 AM`, or the date of another day; empty when the time can't be read. */
export function checkedAt(scan: CatalogSecurityScan | undefined): string {
  const at = new Date(scan?.scannedAt ?? '');
  if (Number.isNaN(at.getTime())) return '';
  return isSameHostDay(at, new Date())
    ? `Today, ${formatHostDate(at, { hour: 'numeric', minute: '2-digit' })}`
    : formatHostDate(at, { dateStyle: 'medium', timeStyle: 'short' });
}

/** The warning above an app's page, if this version needs one. */
export const SecurityWarning: Component<{ scan?: CatalogSecurityScan; /** This very version is installed. */ installed: boolean }> = (props) => {
  const result = () => securityResult(props.scan);
  const paused = () => installsPaused(props.scan);
  return (
    <>
      <Show when={result() === 'problem'}>
        <void-alert color="error" data-security-warning={props.installed ? 'installed' : paused() ? 'paused' : 'problem'}>
          <void-alert-title>{paused() && !props.installed ? PAUSED_TITLE : 'A serious problem was found in this version'}</void-alert-title>
          <Show when={props.installed || paused()}>
            <void-alert-description>
              {props.installed ? `${IN_FORT_TEXT}${paused() ? ' New people can’t add it until the problem is fixed.' : ''}` : PAUSED_TEXT}
            </void-alert-description>
          </Show>
        </void-alert>
      </Show>
      <Show when={result() === 'allowed'}>
        <void-alert color="caution" data-security-warning="allowed">
          <void-alert-title>{RESULT_TEXT.allowed}</void-alert-title>
          <void-alert-description>An admin of the store made an exception. {props.scan?.waiverDisclosure}</void-alert-description>
        </void-alert>
      </Show>
    </>
  );
};

const WEIGHT_TEXT: Readonly<Record<Weight, string>> = { serious: 'Serious.', small: 'Small.', unknown: '' };

/** "What the security check found": nothing at all when there is nothing to list. */
export const SecurityFindings: Component<{ items: FoundItem[]; /** Only for somebody who has it: what to do about it. */ remedies: boolean }> = (props) => (
  <Show when={props.items.length > 0}>
    <void-section data-security-findings>
      <void-section-head><h2>What the security check found</h2></void-section-head>
      <ul class="security-check__list">
        <For each={props.items}>
          {(item) => (
            <li data-finding={item.weight}>
              <svg class={`security-check__sign security-check__sign--${item.weight}`} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01" />
              </svg>
              <div class="security-check__finding">
                <strong>{item.summary}</strong>
                <span class="security-check__where">{[WEIGHT_TEXT[item.weight], item.where].filter(Boolean).join(' ')}</span>
                <Show when={props.remedies && item.remedy}>
                  <span><span class="security-check__where">What you can do:</span> {item.remedy}</span>
                </Show>
              </div>
            </li>
          )}
        </For>
      </ul>
    </void-section>
  </Show>
);

export const findingsOf = (scan: CatalogSecurityScan | undefined): FoundItem[] => (scan?.findings ?? []).map(foundItem);

/** An installed release with a known problem, where the store lists another release or none. */
export const InstalledProblem: Component<{ label: string; items: FoundItem[] }> = (props) => (
  <Show when={props.items.length > 0}>
    <void-alert color="error" data-security-warning="other-version">
      <void-alert-title>Serious problem in {props.label}</void-alert-title>
      <void-alert-description>{IN_FORT_TEXT}</void-alert-description>
    </void-alert>
    <SecurityFindings items={props.items} remedies />
  </Show>
);
