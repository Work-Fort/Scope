// SPDX-License-Identifier: Apache-2.0
/**
 * Which workflows of the App Store a fort has, kept on this device. A template
 * doesn't say which workflow it came from, so the list knows it only for those
 * that this device added or saw as added on their page.
 */
import { shellStorage } from './shell-storage';

export interface AddedWorkflow {
  source: string;
  entry_digest: string;
  template: string;
}

const ADDED_PREFIX = 'workfort:app-store:workflows:';

const isAdded = (v: unknown): v is AddedWorkflow =>
  typeof v === 'object' && v !== null && (['source', 'entry_digest', 'template'] as const).every((k) => typeof (v as Record<string, unknown>)[k] === 'string');

export function addedWorkflows(fort: string): AddedWorkflow[] {
  try {
    const list: unknown = JSON.parse(shellStorage.getItem(ADDED_PREFIX + fort) ?? '[]');
    return Array.isArray(list) ? list.filter(isAdded) : [];
  } catch {
    return [];
  }
}

export function rememberAdded(fort: string, { workflow, source }: { workflow: { entry_digest: string }; source: { id: string } }, template: string): void {
  const added = { source: source.id, entry_digest: workflow.entry_digest, template };
  const others = addedWorkflows(fort).filter((a) => a.source !== added.source || a.entry_digest !== added.entry_digest);
  try {
    shellStorage.setItem(ADDED_PREFIX + fort, JSON.stringify([...others, added]));
  } catch {
    // Storage unavailable: the workflow's page still knows it.
  }
}

/** Drops all that is recorded for a fort. */
export function clearAddedWorkflows(fort: string): void {
  try {
    shellStorage.removeItem(ADDED_PREFIX + fort);
  } catch {
    // Storage unavailable: there is nothing to drop.
  }
}
