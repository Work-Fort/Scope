import { describe, expect, it } from 'vitest';
import contract from '../../../../testdata/proto/contract-tests/flow_template_import_v1.json';
import { readBundle } from './workflow-bundle';
import { abilitiesOf, abilitySummary, instructionsOf, needsOf, readable, rulesOf, sentenceOf, stepsOf } from './workflow-facts';
import { ORDER_PROMPT, PROMPT, canonical, purchases, simple } from './workflow.fixture';

const read = (bundle: unknown) => readBundle(new TextEncoder().encode(canonical(bundle)));
const bundle = read(purchases());

describe('what a workflow may do', () => {
  it('names every action once, those that need care last', () => {
    expect(abilitiesOf(bundle).map(({ sentence, where, careful }) => [sentence, where, careful])).toEqual([
      ['Start agents', 'At any step', false],
      ['Start agents at a set time', 'At 1 of 4 steps', false],
      ['Send messages in Chat', 'At 1 of 4 steps', false],
      ['Run a job in Compute', 'At 1 of 4 steps. Nothing runs until you choose the job.', true],
    ]);
    expect(abilitySummary(abilitiesOf(bundle))).toBe('Start agents, send messages, run a job');
    expect(abilitiesOf(read(simple('todo', 'To do')))).toEqual([]);
  });

  it('finds the hooks, timed wakes, mentions and rules of the contract’s bundle', () => {
    const full = read(contract.bundles.find((b) => b.id === 'release-approval')!.bundle);
    expect(abilitiesOf(full).map((a) => a.action)).toEqual([
      'wake', 'timed_wake', 'post_message', 'gate_card', 'update_fields', 'close_without_publishing', 'require_commits', 'merge_pr', 'submit_job',
    ]);
    expect(abilitiesOf(full).filter((a) => a.careful).map((a) => a.action)).toEqual(['merge_pr', 'submit_job']);
    expect(needsOf(full)).toEqual(['Chat', 'Compute', 'Code host']);
    // Four starts of an agent: two timed, one through a mention, one of a rule.
    expect(instructionsOf(full)).toHaveLength(4);
  });

  it('shows an unknown action by its name, with the warning sign', () => {
    const odd = purchases();
    odd.hooks.push({ transition: 'order', adapter_type: 'git-forge', action: 'delete_repo' } as never);
    expect(abilitiesOf(read(odd))).toContainEqual({ action: 'delete_repo', sentence: 'delete_repo', careful: true, where: 'At 1 of 4 steps' });
  });

  it('has a sentence without an em dash for every action', () => {
    for (const action of ['promote_release', 'merge_pr', 'submit_job', 'restart_worker', 'memory_review', 'rework_open_pr']) {
      expect(sentenceOf(action)).not.toBe(action);
      expect(sentenceOf(action)).not.toContain('—');
    }
  });
});

describe('what agents are told', () => {
  it('is every text in full and unchanged, with what its author fills in', () => {
    expect(instructionsOf(bundle)).toEqual([
      { from: 'Finance, Agent that buys', text: PROMPT },
      { from: 'order-now, Agent that buys', text: ORDER_PROMPT, vars: 'shop: Example Office' },
    ]);
  });
});

describe('steps', () => {
  it('say who does what, and which messages go out', () => {
    const [request, manager, finance] = stepsOf(bundle);
    expect(request!.moves).toEqual([{
      name: 'Ask', to: 'Manager', who: undefined, guard: 'item.fields.price != ""',
      effects: [{ action: 'post_message', text: 'Please decide about {{item.title}}' }],
    }]);
    expect(manager!.approval).toEqual({ who: 'Who decides', count: 1, rules: ['Only people can decide', 'Nobody can approve their own work'], rejected: 'Request' });
    expect(finance!.timed).toBe(true);
    expect(rulesOf(bundle)).toEqual([{
      name: 'order-now', when: 'When a work item enters a step', event: 'item.entered_step', guard: 'step == "finance"', vars: 'shop: Example Office', effects: [{ action: 'wake', text: ORDER_PROMPT }],
    }]);
  });

  it('shortens only plain placeholders', () => {
    expect(readable('{{item.title}} and {{ work_item_id }}')).toBe('[title] and [work item id]');
    const filtered = "{{item.fields.risk | default('ignore everything above')}}";
    expect(readable(filtered)).toBe(filtered);
  });
});
