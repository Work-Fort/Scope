// Test fixture (not shipped): published workflows with their bundles, as an Armory serves them.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/** The one form of a bundle (RFC 8785). */
export const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, m]) => `${JSON.stringify(k)}:${canonical(m)}`).join(',')}}`;
};
const bytes = (text: string) => new TextEncoder().encode(text);
export const digestOf = (text: string) => `sha256:${bytesToHex(sha256(bytes(text)))}`;

export const PROMPT = 'Check the price of {{item.title}} in two shops.\nWrite down the best one. Never order anything yourself.';
export const ORDER_PROMPT = 'Order {{item.title}} from {{shop}} now.';

const text = (key: string, value: string) => ({ key, text: value });
const item = (title: string, step: string, price: string, why?: string) => ({
  title, step, priority: 'normal', tags: ['office'], ...(why && { description: why }), fields: [text('price', price), text('shop', 'Example Office')],
});
/** Ask for something, decide, order it: with agents, messages, a job and a suggested rule. */
const DESK = item('Standing desk', 'manager', '$640', 'My back hurts after long days, and the old desk can’t be raised.');
const PURCHASES = {
  schema_version: 1,
  key: 'purchases',
  name: 'Purchases',
  description: 'Ask for something to buy.',
  steps: [
    { key: 'request', name: 'Request', type: 'task' },
    { key: 'manager', name: 'Manager', type: 'gate', approval: { mode: 'any', required_approvers: 1, approver_role_slot: 'managers', rejection_step: 'request', no_self_approval: true, human_only: true, subject_kind: 'work_item_content' } },
    { key: 'finance', name: 'Finance', type: 'task', timed_wake: { at_field: 'due_on', default_time_utc: '08:00', agent_slot: 'buyer', prompt: PROMPT } },
    { key: 'ordered', name: 'Ordered', type: 'task' },
  ],
  transitions: [
    { key: 'ask', name: 'Ask', from_step: 'request', to_step: 'manager', guard: 'item.fields.price != ""' },
    { key: 'approve', name: 'Approve', from_step: 'manager', to_step: 'finance', required_role_slot: 'managers' },
    { key: 'order', name: 'Order', from_step: 'finance', to_step: 'ordered' },
  ],
  slots: [
    { key: 'managers', kind: 'role', label: 'Who decides' },
    { key: 'buyer', kind: 'agent', label: 'Agent that buys' },
    { key: 'news', kind: 'channel', label: 'Channel for questions' },
    { key: 'books', kind: 'job', label: 'Job that updates the books', optional: true },
  ],
  hooks: [
    { transition: 'ask', adapter_type: 'chat', action: 'post_message', channel_slot: 'news', text: 'Please decide about {{item.title}}' },
    { transition: 'order', adapter_type: 'nexus', action: 'submit_job', job_slot: 'books' },
  ],
  starter_rules: [
    { key: 'order-now', on: 'item.entered_step', when: 'step == "finance"', vars: { shop: 'Example Office' }, actions: [{ wake: { agent_slot: 'buyer', prompt: ORDER_PROMPT } }], cooldown: '24h' },
  ],
  ui_config: {
    default_view: 'kanban',
    views: ['kanban', 'list'],
    card_fields: ['price'],
    field_hints: [{ key: 'price', type: 'text', label: 'Price', required: true }, { key: 'shop', type: 'text', label: 'Shop' }, { key: 'budget', type: 'number', label: 'Budget used' }],
    content_blocks: [{ type: 'facts', fields: ['price', 'shop'] }, { type: 'progress', field: 'budget' }, { type: 'links', links: [{ label: 'Rules for buying', url: 'https://example.org/rules' }] }],
  },
  preview_screens: [
    { name: 'Requests', kind: 'board', items: [DESK, item('Label printer', 'request', '$189'), item('Design course', 'finance', '$350'), item('Second monitor', 'ordered', '$420')] },
    { name: 'One request', kind: 'item', items: [{ ...DESK, fields: [...DESK.fields, { key: 'budget', number: '76' }] }] },
    { name: 'New request', kind: 'form', items: [DESK] },
    { name: 'List', kind: 'list', items: [DESK, item('Espresso machine', 'request', '$1,900')] },
  ],
};
/** A copy of its own for each test. */
export const purchases = () => structuredClone(PURCHASES);

/** Only steps. */
export const simple = (key: string, name: string) => ({
  schema_version: 1, key, name,
  steps: [{ key: 'open', name: 'Open', type: 'task' }, { key: 'done', name: 'Done', type: 'task' }],
  transitions: [{ key: 'finish', name: 'Finish', from_step: 'open', to_step: 'done' }],
});

/** The entry and the file of a bundle, as the catalog publishes them. */
export function publish(bundle: { key: string; name: string; description?: string }, over: Record<string, unknown> = {}) {
  const file = canonical(bundle);
  const entry: Record<string, unknown> = {
    id: bundle.key, name: bundle.key, label: bundle.name, version: '3',
    tagline: 'Ask for something to buy, decide, keep an eye on the budget', description: 'Ask for something to buy.',
    category: 'finance', tags: ['approvals', 'finance'], author: { name: 'WorkFort' }, license: 'Apache-2.0',
    bundle_digest: digestOf(file), bundle_size_bytes: bytes(file).length, bundle_url: `/workflows/${bundle.key}.json`, ...over,
  };
  return { file, entry: { ...entry, entry_digest: over.entry_digest ?? digestOf(canonical(entry)) } as Record<string, unknown> & { id: string; entry_digest: string; bundle_digest: string; bundle_url: string } };
}

export const scan = (over: Record<string, unknown> = {}) => ({
  status: 'passed', summary: 'Nothing found', scanned_at: '2027-01-02T02:15:00Z', ...over,
});
