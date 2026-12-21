// SPDX-License-Identifier: Apache-2.0
/**
 * Made-up sample data for the Access mock-up. No API is called. The shapes are
 * assumptions about the shared policy schema, to be checked against Combine
 * wi_0123c76f before the build (wi_98af52aa):
 *   - access only adds up: there are no "deny" rules;
 *   - one entry is one holder, one capability and one place;
 *   - a place is the whole service, or one named resource of it;
 *   - every capability has a label, a description and a group from its service;
 *   - Hive bundles always apply to the whole service;
 *   - each save makes one numbered version with an author, a time and a note.
 */
export type ServiceId = 'sharkfin' | 'flow' | 'hive';
export type HolderKind = 'team' | 'person' | 'agent';

export interface Capability {
  id: string;
  label: string;
  description: string;
  group: string;
  /** Can be limited to one place (a channel, a project). */
  placeable?: boolean;
}
export interface Service {
  id: ServiceId;
  name: string;
  about: string;
  /** What a place is called here, and the places to choose from. */
  placeWord: string;
  places: string[];
  capabilities: Capability[];
}
export interface Holder {
  id: string;
  name: string;
  kind: HolderKind;
  members?: string[];
}
export interface Entry {
  holder: string;
  capability: string;
  /** Empty: everywhere in the service. */
  place: string;
}
export interface Bundle {
  id: string;
  name: string;
  about: string;
  holders: string[];
  capabilities: Record<ServiceId, string[]>;
}
export interface Version {
  number: number;
  by: string;
  at: string;
  note: string;
  entries: Entry[];
}

export const SERVICES: Service[] = [
  {
    id: 'sharkfin',
    name: 'Sharkfin',
    about: 'Channels and messages',
    placeWord: 'channel',
    places: ['#design', '#general', '#infrastructure', '#releases'],
    capabilities: [
      { id: 'messages.read', group: 'Messages', label: 'Read messages', description: 'See messages and their history.', placeable: true },
      { id: 'messages.send', group: 'Messages', label: 'Send messages', description: 'Post, reply and react.', placeable: true },
      { id: 'messages.delete', group: 'Messages', label: 'Delete any message', description: 'Remove messages written by other people.', placeable: true },
      { id: 'channels.create', group: 'Channels', label: 'Create channels', description: 'Start new public or private channels.' },
      { id: 'channels.rename', group: 'Channels', label: 'Rename channels', description: 'Change a channel’s name. Old links keep working.', placeable: true },
      { id: 'channels.archive', group: 'Channels', label: 'Archive channels', description: 'Close a channel to new messages. It can be reopened.', placeable: true },
      { id: 'members.manage', group: 'Administration', label: 'Manage members', description: 'Add people and agents to a channel, or remove them.', placeable: true },
      { id: 'webhooks.manage', group: 'Administration', label: 'Manage webhooks', description: 'Let outside tools post to a channel.', placeable: true },
    ],
  },
  {
    id: 'flow',
    name: 'Flow',
    about: 'Work items and approvals',
    placeWord: 'project',
    places: ['Mobile app', 'Website'],
    capabilities: [
      { id: 'items.view', group: 'Work items', label: 'View work items', description: 'See items, comments and their history.', placeable: true },
      { id: 'items.edit', group: 'Work items', label: 'Edit work items', description: 'Create items, change fields and comment.', placeable: true },
      { id: 'items.approve', group: 'Work items', label: 'Approve steps', description: 'Pass or reject an item that waits for review.', placeable: true },
      { id: 'templates.edit', group: 'Administration', label: 'Edit templates', description: 'Change the steps that new projects start with.' },
      { id: 'bots.manage', group: 'Administration', label: 'Manage bots', description: 'Add bots and choose what starts them.' },
    ],
  },
  {
    id: 'hive',
    name: 'Hive',
    about: 'Teams, roles and shared memory',
    placeWord: 'team',
    places: ['Design', 'Platform'],
    capabilities: [
      { id: 'teams.view', group: 'Teams', label: 'View teams', description: 'See teams, their members and their projects.' },
      { id: 'teams.manage', group: 'Teams', label: 'Manage teams', description: 'Create teams and change who is in them.', placeable: true },
      { id: 'memory.write', group: 'Memory', label: 'Write shared memory', description: 'Add and change notes that agents read.', placeable: true },
      { id: 'profiles.manage', group: 'Memory', label: 'Manage agent profiles', description: 'Choose the model and instructions an agent runs with.' },
    ],
  },
];

export const HOLDERS: Holder[] = [
  { id: 'design', name: 'Design', kind: 'team', members: ['mira', 'priya', 'scope-dev'] },
  { id: 'platform', name: 'Platform', kind: 'team', members: ['ada', 'jonas', 'flow-lead'] },
  { id: 'ada', name: 'Ada Moreno', kind: 'person' },
  { id: 'jonas', name: 'Jonas Reed', kind: 'person' },
  { id: 'mira', name: 'Mira Okafor', kind: 'person' },
  { id: 'priya', name: 'Priya Nair', kind: 'person' },
  { id: 'tomas', name: 'Tomás Silva', kind: 'person' },
  { id: 'flow-lead', name: 'flow-lead', kind: 'agent' },
  { id: 'release-bot', name: 'release-bot', kind: 'agent' },
  { id: 'scope-dev', name: 'scope-dev', kind: 'agent' },
];

export const BUNDLES: Bundle[] = [
  {
    id: 'contributor',
    name: 'Contributor',
    about: 'Everyday work in every service.',
    holders: ['design', 'platform'],
    capabilities: {
      sharkfin: ['messages.read', 'messages.send', 'channels.create'],
      flow: ['items.view', 'items.edit'],
      hive: ['teams.view'],
    },
  },
  {
    id: 'team-lead',
    name: 'Team lead',
    about: 'Runs a team: approvals, members and clean-up.',
    holders: ['ada', 'priya', 'flow-lead'],
    capabilities: {
      sharkfin: ['messages.delete', 'channels.archive', 'members.manage'],
      flow: ['items.approve'],
      hive: ['teams.manage', 'memory.write'],
    },
  },
];

const e = (holder: string, capability: string, place = ''): Entry => ({ holder, capability, place });

const S1 = [e('platform', 'channels.rename')];
const S2 = [...S1, e('tomas', 'messages.read', '#design'), e('tomas', 'messages.send', '#design')];
const S3 = [...S2, e('release-bot', 'messages.send'), e('jonas', 'channels.archive', '#infrastructure')];
const S4 = [
  ...S2,
  e('release-bot', 'messages.send', '#releases'),
  e('jonas', 'channels.archive', '#infrastructure'),
  e('design', 'webhooks.manage', '#design'),
];
const F1 = [e('tomas', 'items.view', 'Website')];
const F2 = [...F1, e('platform', 'templates.edit'), e('release-bot', 'items.edit', 'Mobile app')];
const H1 = [e('scope-dev', 'memory.write', 'Design')];

/** Oldest first. The last version is what is live. */
export const HISTORY: Record<ServiceId, Version[]> = {
  sharkfin: [
    { number: 1, by: 'Ada Moreno', at: '2026-11-03T09:12:00Z', note: 'First setup', entries: S1 },
    { number: 2, by: 'Priya Nair', at: '2026-11-24T15:40:00Z', note: 'Tomás joins the design review', entries: S2 },
    { number: 3, by: 'Jonas Reed', at: '2026-12-08T11:05:00Z', note: 'Release announcements', entries: S3 },
    { number: 4, by: 'Ada Moreno', at: '2026-12-18T14:20:00Z', note: 'Keep release-bot to #releases, add design webhooks', entries: S4 },
  ],
  flow: [
    { number: 1, by: 'Ada Moreno', at: '2026-11-03T09:30:00Z', note: 'First setup', entries: F1 },
    { number: 2, by: 'Jonas Reed', at: '2026-12-10T10:15:00Z', note: 'Platform owns the templates', entries: F2 },
  ],
  hive: [{ number: 1, by: 'Ada Moreno', at: '2026-11-03T09:45:00Z', note: 'First setup', entries: H1 }],
};
