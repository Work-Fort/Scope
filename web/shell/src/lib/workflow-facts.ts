// SPDX-License-Identifier: Apache-2.0
/**
 * What a workflow may do, what it tells agents and who does what. All of it is
 * worked out from the bundle, never from what its author says about it. The
 * sentences are the approved design's (#workfort-architecture#3499,
 * #workfort-design#1197), the same as in Armory.
 */
import type { WorkflowBundle, WorkflowBundleRuleAction } from '@workfort/proto';

/** What an action is called, in the order of the list. Those that need care come last. */
const SENTENCES: ReadonlyMap<string, string> = new Map([
  ['wake', 'Start agents'],
  ['timed_wake', 'Start agents at a set time'],
  ['restart_worker', 'Start an agent’s work again'],
  ['memory_review', 'Start a memory review'],
  ['post_message', 'Send messages in Chat'],
  ['gate_card', 'Ask for a decision in Chat'],
  ['create_item', 'Add work items'],
  ['transition', 'Move work items to another step'],
  ['update_fields', 'Change details of work items'],
  ['link', 'Connect work items'],
  ['require_reason', 'Ask for a reason before moving on'],
  ['rework_open_pr', 'Send work back while its pull request is open'],
  ['rework_from_review', 'Send work back after a review'],
  ['close_without_publishing', 'Close work items without publishing'],
  ['require_commits', 'Checks that there is new code before moving on'],
  ['publish_branch', 'Upload code to the code host'],
  ['open_pr', 'Open a pull request'],
  ['comment_issue', 'Comment on issues and pull requests'],
  ['close_issue', 'Close issues'],
  ['merge_pr', 'Merge code'],
  ['promote_release', 'Publish a release, only after somebody approved it'],
  ['submit_job', 'Run a job in Compute'],
]);
const ORDER = [...SENTENCES.keys()];
const CAREFUL: ReadonlySet<string> = new Set(['merge_pr', 'promote_release', 'submit_job']);

/** An action without a sentence is shown by its name, and never left out. */
export const sentenceOf = (action: string) => SENTENCES.get(action) ?? action;
/** Whether an action has the yellow sign: also one that this version doesn't know. */
export const isCareful = (action: string) => CAREFUL.has(action) || !SENTENCES.has(action);

/** Something the workflow does by itself, and the author's text that goes out with it. */
export interface Effect {
  action: string;
  text?: string;
}

/** Who or what a slot stands for, in the author's words. */
function slotNames(bundle: WorkflowBundle): (key: string) => string | undefined {
  const names = new Map(bundle.slots.map((s) => [s.key, s.label || s.key]));
  return (key) => (key ? (names.get(key) ?? key) : undefined);
}

const moveName = (bundle: WorkflowBundle, key: string) => bundle.transitions.find((t) => t.key === key)?.name ?? key;
const lines = (...parts: (string | undefined)[]) => parts.filter(Boolean).join('\n') || undefined;
const assigned = (fields: Record<string, string>) => Object.entries(fields).map(([name, value]) => `${name}: ${value}`).join('\n');

/** What one action of a rule does. A mention in a message starts an agent, too. */
function ruleEffects(bundle: WorkflowBundle, { kind }: WorkflowBundleRuleAction): Effect[] {
  switch (kind.case) {
    case 'createItem':
      return [{ action: 'create_item', text: lines(kind.value.title, kind.value.description, assigned(kind.value.fields)) }];
    case 'transition':
      return [{ action: 'transition', text: moveName(bundle, kind.value.transition) }];
    case 'updateFields':
      return [{ action: 'update_fields', text: lines(assigned(kind.value.fields)) }];
    case 'post':
      return [{ action: 'post_message', text: kind.value.text }, ...(kind.value.mentionSlots.length ? [{ action: 'wake', text: kind.value.text }] : [])];
    case 'link':
      return [{ action: 'link', text: kind.value.type || undefined }];
    case 'gateCard':
      return [{ action: 'gate_card', text: lines(kind.value.question, ...kind.value.options.map((o) => `• ${o.label}`)) }];
    case 'restartWorker':
      return [{ action: 'restart_worker' }];
    case 'wake':
      return [{ action: 'wake', text: kind.value.prompt }];
    case undefined:
      return []; // `readBundle` refuses it
  }
}

/** What happens when a transition is taken. */
function moveEffects(bundle: WorkflowBundle, transition: string): Effect[] {
  return bundle.hooks
    .filter((h) => h.transition === transition)
    .flatMap((h) => [{ action: h.action, text: h.text || undefined }, ...(h.mentionField ? [{ action: 'wake', text: h.text || undefined }] : [])]);
}

export interface Ability {
  action: string;
  sentence: string;
  careful: boolean;
  /** Where it happens, such as "At 2 of 4 steps". */
  where: string;
}

/** Everything a workflow may do: each action once. */
export function abilitiesOf(bundle: WorkflowBundle): Ability[] {
  /** The steps where an action happens. A suggested rule isn't bound to one. */
  const found = new Map<string, { steps: Set<string>; byRule: boolean }>();
  const at = (action: string) => {
    if (!found.has(action)) found.set(action, { steps: new Set(), byRule: false });
    return found.get(action)!;
  };
  for (const step of bundle.steps) if (step.timedWake) at('timed_wake').steps.add(step.key);
  for (const t of bundle.transitions) for (const { action } of moveEffects(bundle, t.key)) at(action).steps.add(t.fromStep);
  for (const rule of bundle.starterRules) {
    for (const { action } of rule.actions.flatMap((a) => ruleEffects(bundle, a))) at(action).byRule = true;
    if (rule.failureNotice) at('post_message').byRule = true;
  }
  // An unknown one comes before those that are known to need care.
  const rank = (action: string) => (SENTENCES.has(action) ? ORDER.indexOf(action) : ORDER.indexOf('merge_pr') - 0.5);
  return [...found]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([action, { steps, byRule }]) => ({
      action,
      sentence: sentenceOf(action),
      careful: isCareful(action),
      where: (byRule ? 'At any step' : `At ${steps.size} of ${bundle.steps.length} steps`) +
        (action === 'submit_job' ? '. Nothing runs until you choose the job.' : ''),
    }));
}

/** The abilities in one line, such as "Start agents, send messages, run a job". */
export function abilitySummary(abilities: readonly Ability[]): string {
  const short = abilities.map(({ action, sentence }) =>
    sentenceOf(action === 'timed_wake' ? 'wake' : action) === sentence ? sentence.replace(/ in (?:Chat|Compute)$|,.*$/, '') : sentenceOf('wake'));
  return [...new Set(short)].map((text, i) => (i === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1))).join(', ');
}

export interface Instruction {
  /** Where it comes from and which agent gets it, by the author's names. */
  from: string;
  /** The whole text, as written. */
  text: string;
  /** The author's texts for placeholders of their own: an agent reads them, too. */
  vars?: string;
}

/** Every text that an agent is started with, in full. */
export function instructionsOf(bundle: WorkflowBundle): Instruction[] {
  const slot = slotNames(bundle);
  const from = (...names: (string | undefined)[]) => names.filter(Boolean).join(', ');
  return [
    ...bundle.steps.flatMap((s) => (s.timedWake ? [{ from: from(s.name, slot(s.timedWake.agentSlot)), text: s.timedWake.prompt }] : [])),
    ...bundle.hooks.flatMap((h) => (h.mentionField && h.text ? [{ from: from(moveName(bundle, h.transition), h.mentionField), text: h.text }] : [])),
    ...bundle.starterRules.flatMap((rule) =>
      rule.actions.flatMap(({ kind }) => {
        const vars = assigned(rule.vars) || undefined;
        if (kind.case === 'wake') return [{ from: from(rule.key, slot(kind.value.agentSlot)), text: kind.value.prompt, vars }];
        if (kind.case === 'post' && kind.value.mentionSlots.length) return [{ from: from(rule.key, ...kind.value.mentionSlots.map(slot)), text: kind.value.text, vars }];
        return [];
      })),
  ];
}

export const instructionCount = (count: number) => (count === 1 ? '1 instruction' : `${count} instructions`);

/** The parts of WorkFort that a workflow needs. */
export function needsOf({ hooks, slots }: WorkflowBundle): string[] {
  return [
    ...(slots.some((s) => s.kind === 'channel') ? ['Chat'] : []),
    ...(slots.some((s) => s.kind === 'job') ? ['Compute'] : []),
    ...(hooks.some((h) => h.adapterType === 'git-forge') ? ['Code host'] : []),
  ];
}

/**
 * The author's text without raw code: `{{item.title}}` is "[title]". One with a
 * filter stays as it is, because a filter can bring words of its own.
 */
export const readable = (text: string) => text.replace(/\{\{\s*(?:[A-Za-z_][\w-]*\.)*([A-Za-z_][\w-]*)\s*\}\}/g, (_, name: string) => `[${name.replaceAll('_', ' ')}]`);

export interface Move {
  name: string;
  to: string;
  /** Who may do it; undefined when that is left open. */
  who?: string;
  guard: string;
  effects: Effect[];
}

export interface StepRow {
  name: string;
  approval?: { who?: string; count: number; rules: string[]; rejected?: string };
  /** Agents start here at a set time. */
  timed: boolean;
  moves: Move[];
}

/** Every step in order, with who does what there. */
export function stepsOf(bundle: WorkflowBundle): StepRow[] {
  const slot = slotNames(bundle);
  const stepName = (key: string) => bundle.steps.find((s) => s.key === key)?.name;
  return bundle.steps.map(({ key, name, approval, timedWake }) => ({
    name,
    approval: approval && {
      who: slot(approval.approverRoleSlot),
      count: approval.requiredApprovers,
      rules: [
        ...(approval.mode === 'unanimous' ? ['Everybody has to agree'] : []),
        ...(approval.humanOnly ? ['Only people can decide'] : []),
        ...(approval.noSelfApproval ? ['Nobody can approve their own work'] : []),
        ...(approval.requireSignature ? ['Needs a signature'] : []),
        ...(approval.allowNonApproverClose ? ['Others can close it without a decision'] : []),
      ],
      rejected: stepName(approval.rejectionStep),
    },
    timed: !!timedWake,
    moves: bundle.transitions.filter((t) => t.fromStep === key).map((t) => ({
      name: t.name,
      to: stepName(t.toStep) ?? t.toStep,
      who: slot(t.requiredRoleSlot),
      guard: t.guard,
      effects: moveEffects(bundle, t.key),
    })),
  }));
}

/** When a rule runs. An event without words is shown by its name. */
const EVENTS: ReadonlyMap<string, string> = new Map([
  ['item.created', 'When a work item is added'],
  ['item.entered_step', 'When a work item enters a step'],
  ['item.left_step', 'When a work item leaves a step'],
  ['item.unblocked', 'When a work item can go on'],
  ['item.stale', 'When a work item has not moved for a while'],
  ['gate.approved', 'When somebody approves'],
  ['gate.rejected', 'When somebody declines'],
  ['instance.idle', 'When few work items are left'],
  ['schedule', 'At set times'],
  ['upstream.release.ready', 'When a release is ready'],
  ['upstream.release.failed', 'When a release fails'],
  ['upstream.issue.opened', 'When somebody opens an issue'],
]);
const eventName = (on: string) =>
  EVENTS.get(on) ?? (on.startsWith('upstream.pull_request.') ? 'When a pull request changes' : on.startsWith('upstream.ci.') ? 'When automatic checks report something' : on);

export interface RuleRow {
  name: string;
  when: string;
  /** The event as it is written, with its time. */
  event: string;
  guard: string;
  /** The author's texts for placeholders of their own. */
  vars?: string;
  effects: Effect[];
}

/** The rules that the author suggests. None runs because the workflow was added. */
export function rulesOf(bundle: WorkflowBundle): RuleRow[] {
  return bundle.starterRules.map((rule) => ({
    name: rule.key,
    when: eventName(rule.on),
    event: [rule.on, rule.schedule, rule.after].filter(Boolean).join(' '),
    guard: rule.when,
    vars: assigned(rule.vars) || undefined,
    effects: [
      ...rule.actions.flatMap((a) => ruleEffects(bundle, a)),
      ...(rule.failureNotice ? [{ action: 'post_message', text: rule.failureNotice }] : []),
    ],
  }));
}
